#include <jni.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include "sqlite3.h"
#include "sqlite_volume.h"

#define API(method) Java_android_jsruntime_platform_NativeSqlite_##method
#define STMT(ptr) ((sqlite3_stmt *)(intptr_t)(ptr))
#define DB(ptr) ((sqlite3 *)(intptr_t)(ptr))

// 只有 Kotlin 私有包装器持有指针。所有 SQL 文本和结果均按标准 UTF-8 传递。
static void fail(JNIEnv *env, const char *message) {
    jclass type = (*env)->FindClass(env, "java/io/IOException");
    if (!type || (*env)->ExceptionCheck(env)) return;
    (*env)->ThrowNew(env, type, message);
    (*env)->DeleteLocalRef(env, type);
}

static unsigned char *read_bytes(JNIEnv *env, jbyteArray src, int *length) {
    if (!src) {
        fail(env, "Missing SQLite input");
        return NULL;
    }
    const jsize size = (*env)->GetArrayLength(env, src);
    if ((*env)->ExceptionCheck(env)) return NULL;
    if (size < 0 || size == INT_MAX) {
        fail(env, "Invalid SQLite input length");
        return NULL;
    }
    unsigned char *result = sqlite3_malloc64((sqlite3_uint64)size + 1);
    if (!result) {
        fail(env, "SQLite allocation failed");
        return NULL;
    }
    if (size > 0) {
        (*env)->GetByteArrayRegion(env, src, 0, size, (jbyte *)result);
        if ((*env)->ExceptionCheck(env)) {
            sqlite3_free(result);
            return NULL;
        }
    }
    result[size] = 0;
    if (length) *length = size;
    return result;
}

static jbyteArray bytes(JNIEnv *env, const void *data, sqlite3_int64 size) {
    if (size < 0 || size > INT_MAX || (!data && size)) {
        fail(env, "Invalid SQLite output");
        return NULL;
    }
    jbyteArray result = (*env)->NewByteArray(env, (jsize)size);
    if (!result || (*env)->ExceptionCheck(env)) return NULL;
    if (size) {
        (*env)->SetByteArrayRegion(env, result, 0, (jsize)size, (const jbyte *)data);
        if ((*env)->ExceptionCheck(env)) return NULL;
    }
    return result;
}

static jbyteArray text(JNIEnv *env, const char *value) {
    return value ? bytes(env, value, (sqlite3_int64)strlen(value)) : NULL;
}

// 只在 SQLite 进入回调时，从当前已附加的工作线程取得 JNIEnv。连接的互斥锁保护引用和回调编号。
typedef struct {
    JavaVM *vm;
    jobject owner;
    jmethodID method;
    int authorizer;
    unsigned next_group;
} Receiver;

typedef struct {
    int type;
    sqlite3_int64 number;
    const void *data;
    int length;
} Argument;

static JNIEnv *current_env(Receiver *receiver) {
    JNIEnv *env = NULL;
    if ((*receiver->vm)->GetEnv(receiver->vm, (void **)&env, JNI_VERSION_1_6) != JNI_OK) return NULL;
    return env;
}

static void release_receiver(void *data) {
    Receiver *receiver = data;
    JNIEnv *env = current_env(receiver);
    if (env && receiver->owner) (*env)->DeleteGlobalRef(env, receiver->owner);
    sqlite3_free(receiver);
}

static int install_receiver(JNIEnv *env, jobject self, sqlite3 *db) {
    JavaVM *vm = NULL;
    if ((*env)->GetJavaVM(env, &vm) != JNI_OK || !vm) return SQLITE_ERROR;
    jclass cls = (*env)->GetObjectClass(env, self);
    if (!cls || (*env)->ExceptionCheck(env)) return SQLITE_ERROR;
    jmethodID method = (*env)->GetMethodID(env, cls, "invokeSqlite", "(III[[B)[B");
    (*env)->DeleteLocalRef(env, cls);
    if (!method || (*env)->ExceptionCheck(env)) return SQLITE_ERROR;
    Receiver *receiver = sqlite3_malloc(sizeof(*receiver));
    if (!receiver) return SQLITE_NOMEM;
    *receiver = (Receiver){.vm = vm, .method = method};
    receiver->owner = (*env)->NewGlobalRef(env, self);
    if (!receiver->owner || (*env)->ExceptionCheck(env)) {
        release_receiver(receiver);
        return SQLITE_NOMEM;
    }
    return sqlite3_set_clientdata(db, "javascript", receiver, release_receiver);
}

static Argument string_arg(const char *text_value) {
    if (!text_value) return (Argument){.type = SQLITE_NULL};
    return (Argument){.type = SQLITE_TEXT, .data = text_value, .length = (int)strlen(text_value)};
}

static Argument integer_arg(sqlite3_int64 value) {
    return (Argument){.type = SQLITE_INTEGER, .number = value};
}

static jbyteArray encode_argument(JNIEnv *env, const Argument *arg) {
    const int numeric = arg->type == SQLITE_INTEGER || arg->type == SQLITE_FLOAT;
    const int size = numeric ? 8 : arg->length;
    const void *source = numeric ? (const void *)&arg->number : arg->data;
    if (size < 0 || size == INT_MAX || (size && !source)) return NULL;
    jbyteArray array = (*env)->NewByteArray(env, size + 1);
    if (!array || (*env)->ExceptionCheck(env)) return NULL;
    const jbyte tag = (jbyte)arg->type;
    (*env)->SetByteArrayRegion(env, array, 0, 1, &tag);
    if (!(*env)->ExceptionCheck(env) && size)
        (*env)->SetByteArrayRegion(env, array, 1, size, source);
    if ((*env)->ExceptionCheck(env)) {
        (*env)->DeleteLocalRef(env, array);
        return NULL;
    }
    return array;
}

static unsigned char *exchange(Receiver *receiver, int fn, int phase, int group,
                               int count, const Argument *args, int *size) {
    JNIEnv *env = current_env(receiver);
    if (!env || (*env)->ExceptionCheck(env)) return NULL;
    jclass type = (*env)->FindClass(env, "[B");
    if (!type || (*env)->ExceptionCheck(env)) return NULL;
    jobjectArray values = (*env)->NewObjectArray(env, count, type, NULL);
    (*env)->DeleteLocalRef(env, type);
    if (!values || (*env)->ExceptionCheck(env)) return NULL;
    for (int i = 0; i < count; i++) {
        jbyteArray value = encode_argument(env, &args[i]);
        if (!value) {
            (*env)->DeleteLocalRef(env, values);
            return NULL;
        }
        (*env)->SetObjectArrayElement(env, values, i, value);
        (*env)->DeleteLocalRef(env, value);
        if ((*env)->ExceptionCheck(env)) {
            (*env)->DeleteLocalRef(env, values);
            return NULL;
        }
    }
    jbyteArray answer = (jbyteArray)(*env)->CallObjectMethod(env, receiver->owner, receiver->method,
                                                            fn, phase, group, values);
    (*env)->DeleteLocalRef(env, values);
    if ((*env)->ExceptionCheck(env) || !answer) return NULL;
    unsigned char *result = read_bytes(env, answer, size);
    (*env)->DeleteLocalRef(env, answer);
    return result;
}

static int decision(Receiver *receiver, int fn, int phase, int count, const Argument *args, int fallback) {
    int size = 0;
    unsigned char *result = exchange(receiver, fn, phase, 0, count, args, &size);
    sqlite3_int64 number = fallback;
    if (result && size == 9 && result[0] == SQLITE_INTEGER) memcpy(&number, result + 1, 8);
    sqlite3_free(result);
    return (int)number;
}

static _Thread_local sqlite3 *deserializing;

static int authorize(void *ctx, int action, const char *a, const char *b, const char *schema, const char *cause) {
    // 附加文件和 VACUUM INTO 会绕开会话的目录授权。临时数据由编译选项留在内存中。
    if (action == SQLITE_ATTACH && (!a || strcmp(a, ":memory:") != 0)) {
        // sqlite3_deserialize 内部通过 ATTACH x 重开内存库，仅在该次调用栈上允许。
        if (!deserializing || ctx != deserializing || !a || strcmp(a, "x") != 0) return SQLITE_DENY;
    }
    if (action == SQLITE_PRAGMA && b && a &&
        (!sqlite3_stricmp(a, "temp_store_directory") || !sqlite3_stricmp(a, "data_store_directory"))) return SQLITE_DENY;
    Receiver *receiver = sqlite3_get_clientdata(ctx, "javascript");
    if (receiver && receiver->authorizer) {
        Argument args[] = {integer_arg(action), string_arg(a), string_arg(b), string_arg(schema), string_arg(cause)};
        return decision(receiver, receiver->authorizer, 5, 5, args, SQLITE_DENY);
    }
    return SQLITE_OK;
}

JNIEXPORT jlong JNICALL API(nativeVolume)(JNIEnv *env, jobject self, jlong handle, jint action, jbyteArray image) {
    (void)self;
    sqlite3_vfs *vfs = (sqlite3_vfs *)(intptr_t)handle;
    if (action == 0) {
        int size;
        unsigned char *data = read_bytes(env, image, &size);
        if (!data) return 0;
        vfs = volume_create(data, size);
        if (!vfs) {
            sqlite3_free(data);
            fail(env, "Unable to create SQLite volume");
        }
    } else if (!vfs) {
        fail(env, "Missing SQLite volume");
    } else if (action == 1) volume_retain(vfs);
    else if (action == 2) return volume_changed(vfs);
    else if (action == 3) {
        volume_release(vfs);
        return 0;
    }
    return (jlong)(intptr_t)vfs;
}

JNIEXPORT jbyteArray JNICALL API(nativeWal)(JNIEnv *env, jobject self, jlong handle) {
    (void)self;
    const unsigned char *data = NULL;
    sqlite3_int64 size = 0;
    if (!handle || !volume_wal((sqlite3_vfs *)(intptr_t)handle, &data, &size)) return NULL;
    return bytes(env, data, size);
}

JNIEXPORT jlong JNICALL API(nativeOpen)(JNIEnv *env, jobject self, jint fd, jint flags, jint timeout, jlong handle) {
    struct stat held;
    char path[PATH_MAX + 1] = ":memory:";
    if (fd >= 0) {
        char descriptor[64];
        snprintf(descriptor, sizeof(descriptor), "/proc/self/fd/%d", fd);
        const ssize_t n = readlink(descriptor, path, PATH_MAX);
        if (n <= 0 || n >= PATH_MAX || path[0] != '/' || fstat(fd, &held) != 0 || !S_ISREG(held.st_mode)) {
            fail(env, "SQLITE_CANTOPEN");
            return 0;
        }
        path[n] = 0;
    }
    // SQLite 需要为同一主文件维护 WAL 与 SHM。通过借用的描述符确定目标，禁止跟随链接，并复核文件身份。
    sqlite3 *db = NULL;
    const int mode = (flags & 1) ? SQLITE_OPEN_READONLY : SQLITE_OPEN_READWRITE;
    sqlite3_vfs *vfs = (sqlite3_vfs *)(intptr_t)handle;
    int rc = sqlite3_open_v2(vfs ? "volume.db" : path, &db, mode | SQLITE_OPEN_FULLMUTEX | SQLITE_OPEN_NOFOLLOW,
                             vfs ? vfs->zName : NULL);
    if (fd >= 0 && rc == SQLITE_OK) {
        struct stat actual;
        if (lstat(path, &actual) != 0 || actual.st_dev != held.st_dev || actual.st_ino != held.st_ino)
            rc = SQLITE_CANTOPEN;
    }
    if (rc != SQLITE_OK) {
        if (db) sqlite3_close_v2(db);
        fail(env, "SQLITE_CANTOPEN");
        return 0;
    }
    sqlite3_extended_result_codes(db, 1);
    sqlite3_busy_timeout(db, timeout);
    sqlite3_db_config(db, SQLITE_DBCONFIG_ENABLE_FKEY, !!(flags & 2), NULL);
    sqlite3_db_config(db, SQLITE_DBCONFIG_DQS_DDL, !!(flags & 4), NULL);
    sqlite3_db_config(db, SQLITE_DBCONFIG_DQS_DML, !!(flags & 4), NULL);
    sqlite3_db_config(db, SQLITE_DBCONFIG_DEFENSIVE, !!(flags & 8), NULL);
    if (install_receiver(env, self, db) != SQLITE_OK) {
        sqlite3_close_v2(db);
        if (!(*env)->ExceptionCheck(env)) fail(env, "Cannot initialize SQLite callbacks");
        return 0;
    }
    sqlite3_set_authorizer(db, authorize, db);
    return (jlong)(intptr_t)db;
}

JNIEXPORT jint JNICALL API(nativeExec)(JNIEnv *env, jobject self, jlong db, jbyteArray sql) {
    (void)self;
    unsigned char *input = read_bytes(env, sql, NULL);
    if (!input) return SQLITE_NOMEM;
    const int rc = sqlite3_exec(DB(db), (const char *)input, NULL, NULL, NULL);
    sqlite3_free(input);
    return rc;
}

JNIEXPORT jlong JNICALL API(nativePrepare)(JNIEnv *env, jobject self, jlong db, jbyteArray sql) {
    (void)self;
    int length;
    unsigned char *input = read_bytes(env, sql, &length);
    if (!input) return 0;
    sqlite3_stmt *statement = NULL;
    const int rc = sqlite3_prepare_v3(DB(db), (const char *)input, length, SQLITE_PREPARE_PERSISTENT, &statement, NULL);
    sqlite3_free(input);
    if (rc != SQLITE_OK) return 0;
    return (jlong)(intptr_t)statement;
}

JNIEXPORT jlong JNICALL API(nativeDbValue)(JNIEnv *env, jobject self, jlong db, jint op, jint arg, jint value) {
    (void)env;
    (void)self;
    sqlite3 *connection = DB(db);
    switch (op) {
        case 0: return sqlite3_extended_errcode(connection);
        case 1: return sqlite3_get_autocommit(connection);
        case 2: return sqlite3_changes64(connection);
        case 3: return sqlite3_last_insert_rowid(connection);
        case 4: return sqlite3_limit(connection, arg, value);
        case 5: return sqlite3_db_config(connection, SQLITE_DBCONFIG_DEFENSIVE, arg, NULL);
        case 6: sqlite3_interrupt(connection); return 0;
        case 7: return sqlite3_close_v2(connection);
        default: return SQLITE_MISUSE;
    }
}

JNIEXPORT jbyteArray JNICALL API(nativeError)(JNIEnv *env, jobject self, jlong db, jint code) {
    (void)self;
    return text(env, code ? sqlite3_errstr(code) : sqlite3_errmsg(DB(db)));
}

JNIEXPORT jlong JNICALL API(nativeValue)(JNIEnv *env, jobject self, jlong stmt, jint op, jint index) {
    (void)env;
    (void)self;
    sqlite3_stmt *s = STMT(stmt);
    switch (op) {
        case 0: return sqlite3_bind_parameter_count(s);
        case 1: return sqlite3_column_count(s);
        case 2: return sqlite3_step(s);
        case 3: return sqlite3_column_type(s, index);
        case 4: return sqlite3_column_int64(s, index);
        case 5: {
            const double value = sqlite3_column_double(s, index);
            jlong bits;
            memcpy(&bits, &value, sizeof(bits));
            return bits;
        }
        case 6: return sqlite3_reset(s);
        case 7: return sqlite3_clear_bindings(s);
        case 8: return sqlite3_finalize(s);
        case 9: return sqlite3_stmt_readonly(s);
        case 10: return sqlite3_stmt_status(s, SQLITE_STMTSTATUS_REPREPARE, 1);
        default: return SQLITE_MISUSE;
    }
}

JNIEXPORT jbyteArray JNICALL API(nativeBytes)(JNIEnv *env, jobject self, jlong stmt, jint op, jint index) {
    (void)self;
    sqlite3_stmt *s = STMT(stmt);
    switch (op) {
        case 0: return text(env, sqlite3_bind_parameter_name(s, index));
        case 1: return text(env, sqlite3_column_name(s, index));
        case 2: return text(env, sqlite3_column_origin_name(s, index));
        case 3: return text(env, sqlite3_column_database_name(s, index));
        case 4: return text(env, sqlite3_column_table_name(s, index));
        case 5: return text(env, sqlite3_column_decltype(s, index));
        case 6: return text(env, sqlite3_sql(s));
        case 7: {
            char *expanded = sqlite3_expanded_sql(s);
            jbyteArray result = text(env, expanded);
            sqlite3_free(expanded);
            return result;
        }
        case 8: {
            const void *data = sqlite3_column_text(s, index);
            return bytes(env, data, sqlite3_column_bytes(s, index));
        }
        case 9: {
            const void *data = sqlite3_column_blob(s, index);
            return bytes(env, data, sqlite3_column_bytes(s, index));
        }
        default: return NULL;
    }
}

JNIEXPORT jint JNICALL API(nativeBind)(JNIEnv *env, jobject self, jlong stmt, jint index, jint type,
                                     jlong number, jbyteArray encoded) {
    (void)self;
    sqlite3_stmt *s = STMT(stmt);
    switch (type) {
        case SQLITE_NULL: return sqlite3_bind_null(s, index);
        case SQLITE_INTEGER: return sqlite3_bind_int64(s, index, number);
        case SQLITE_FLOAT: {
            double value;
            memcpy(&value, &number, sizeof(value));
            return sqlite3_bind_double(s, index, value);
        }
        case SQLITE_TEXT:
        case SQLITE_BLOB: {
            int n;
            unsigned char *data = read_bytes(env, encoded, &n);
            if (!data) return SQLITE_NOMEM;
            if (type == SQLITE_TEXT) return sqlite3_bind_text(s, index, (char *)data, n, sqlite3_free);
            return sqlite3_bind_blob(s, index, data, n, sqlite3_free);
        }
        default: return SQLITE_MISUSE;
    }
}

JNIEXPORT jbyteArray JNICALL API(nativeSerialize)(JNIEnv *env, jobject self, jlong db, jbyteArray name) {
    (void)self;
    unsigned char *schema = read_bytes(env, name, NULL);
    if (!schema) return NULL;
    sqlite3_int64 size = 0;
    unsigned char *data = sqlite3_serialize(DB(db), (char *)schema, &size, 0);
    sqlite3_free(schema);
    if (!data) return NULL;
    jbyteArray result = bytes(env, data, size);
    sqlite3_free(data);
    return result;
}

JNIEXPORT jint JNICALL API(nativeDeserialize)(JNIEnv *env, jobject self, jlong db, jbyteArray name,
                                             jbyteArray buffer, jboolean read_only) {
    (void)self;
    unsigned char *schema = read_bytes(env, name, NULL);
    if (!schema) return SQLITE_NOMEM;
    int size;
    unsigned char *data = read_bytes(env, buffer, &size);
    if (!data) {
        sqlite3_free(schema);
        return SQLITE_NOMEM;
    }
    unsigned flags = SQLITE_DESERIALIZE_FREEONCLOSE | SQLITE_DESERIALIZE_RESIZEABLE;
    if (read_only) flags |= SQLITE_DESERIALIZE_READONLY;
    deserializing = DB(db);
    const int rc = sqlite3_deserialize(DB(db), (char *)schema, data, size, size, flags);
    deserializing = NULL;
    sqlite3_free(schema);
    return rc;
}

JNIEXPORT jlong JNICALL API(nativeBackupStart)(JNIEnv *env, jobject self, jlong source, jlong target,
                                               jbyteArray source_name, jbyteArray target_name) {
    (void)self;
    unsigned char *from = read_bytes(env, source_name, NULL);
    if (!from) return 0;
    unsigned char *to = read_bytes(env, target_name, NULL);
    if (!to) {
        sqlite3_free(from);
        return 0;
    }
    sqlite3_backup *job = sqlite3_backup_init(DB(target), (char *)to, DB(source), (char *)from);
    sqlite3_free(to);
    sqlite3_free(from);
    return (jlong)(intptr_t)job;
}

JNIEXPORT jint JNICALL API(nativeBackup)(JNIEnv *env, jobject self, jlong pointer, jint action, jint rate) {
    (void)env;
    (void)self;
    sqlite3_backup *job = (sqlite3_backup *)(intptr_t)pointer;
    switch (action) {
        case 0: return sqlite3_backup_step(job, rate);
        case 1: return sqlite3_backup_pagecount(job);
        case 2: return sqlite3_backup_remaining(job);
        case 3: return sqlite3_backup_finish(job);
        default: return SQLITE_MISUSE;
    }
}

typedef struct {
    Receiver *receiver;
    int id;
} Callback;

static Argument sql_value(sqlite3_value *value) {
    const int type = sqlite3_value_type(value);
    Argument arg = {.type = type};
    if (type == SQLITE_INTEGER) arg.number = sqlite3_value_int64(value);
    else if (type == SQLITE_FLOAT) {
        const double number = sqlite3_value_double(value);
        memcpy(&arg.number, &number, 8);
    } else if (type == SQLITE_BLOB || type == SQLITE_TEXT) {
        if (type == SQLITE_BLOB) arg.data = sqlite3_value_blob(value);
        else arg.data = sqlite3_value_text(value);
        arg.length = sqlite3_value_bytes(value);
    }
    return arg;
}

static void sql_result(sqlite3_context *context, unsigned char *data, int size) {
    if (!data || size < 1) {
        sqlite3_result_error(context, "JavaScript callback failed", -1);
    } else if (data[0] == SQLITE_INTEGER && size == 9) {
        sqlite3_int64 value;
        memcpy(&value, data + 1, 8);
        sqlite3_result_int64(context, value);
    } else if (data[0] == SQLITE_FLOAT && size == 9) {
        double value;
        memcpy(&value, data + 1, 8);
        sqlite3_result_double(context, value);
    } else if (data[0] == SQLITE_TEXT) {
        sqlite3_result_text(context, (const char *)data + 1, size - 1, SQLITE_TRANSIENT);
    } else if (data[0] == SQLITE_BLOB) {
        sqlite3_result_blob(context, data + 1, size - 1, SQLITE_TRANSIENT);
    } else if (data[0] == SQLITE_NULL) {
        sqlite3_result_null(context);
    } else {
        sqlite3_result_error(context, "Returned JavaScript value cannot be converted to a SQLite value", -1);
    }
}

static void run_function(sqlite3_context *ctx, int phase, int count, sqlite3_value **values) {
    Callback *fn = sqlite3_user_data(ctx);
    int group = 0;
    if (phase) {
        unsigned *id = sqlite3_aggregate_context(ctx, sizeof(unsigned));
        if (!id) {
            sqlite3_result_error_nomem(ctx);
            return;
        }
        if (!*id) *id = ++fn->receiver->next_group;
        group = (int)*id;
    }
    Argument *args = count ? sqlite3_malloc64(sizeof(*args) * (sqlite3_uint64)count) : NULL;
    if (count && !args) {
        sqlite3_result_error_nomem(ctx);
        return;
    }
    for (int i = 0; i < count; i++) args[i] = sql_value(values[i]);
    int size = 0;
    unsigned char *result = exchange(fn->receiver, fn->id, phase, group, count, args, &size);
    sqlite3_free(args);
    if (phase != 1 && phase != 4) sql_result(ctx, result, size);
    else if (!result) sqlite3_result_error(ctx, "JavaScript aggregate failed", -1);
    sqlite3_free(result);
}

static void scalar(sqlite3_context *ctx, int n, sqlite3_value **values) {
    run_function(ctx, 0, n, values);
}

static void step(sqlite3_context *ctx, int n, sqlite3_value **values) {
    run_function(ctx, 1, n, values);
}

static void finish(sqlite3_context *ctx) {
    run_function(ctx, 2, 0, NULL);
}

static void current(sqlite3_context *ctx) {
    run_function(ctx, 3, 0, NULL);
}

static void inverse(sqlite3_context *ctx, int n, sqlite3_value **values) {
    run_function(ctx, 4, n, values);
}

JNIEXPORT jint JNICALL API(nativeFunction)(JNIEnv *env, jobject self, jlong handle, jint id, jbyteArray name,
                                           jint arity, jint flags, jint kind) {
    (void)self;
    sqlite3 *db = DB(handle);
    Receiver *receiver = sqlite3_get_clientdata(db, "javascript");
    if (!receiver) return SQLITE_MISUSE;
    if (kind == 3) {
        receiver->authorizer = id;
        return sqlite3_set_authorizer(db, authorize, db);
    }
    char *function = (char *)read_bytes(env, name, NULL);
    if (!function) return SQLITE_NOMEM;
    Callback *fn = sqlite3_malloc(sizeof(*fn));
    if (!fn) {
        sqlite3_free(function);
        return SQLITE_NOMEM;
    }
    *fn = (Callback){receiver, id};
    const int encoding = SQLITE_UTF8 | (flags & (SQLITE_DETERMINISTIC | SQLITE_DIRECTONLY));
    const int result = kind == 2
        ? sqlite3_create_window_function(db, function, arity, encoding, fn, step, finish, current, inverse, sqlite3_free)
        : sqlite3_create_function_v2(db, function, arity, encoding, fn,
                                     kind ? NULL : scalar, kind ? step : NULL, kind ? finish : NULL, sqlite3_free);
    sqlite3_free(function);
    return result;
}

JNIEXPORT jlong JNICALL API(nativeSession)(JNIEnv *env, jobject self, jlong handle, jbyteArray schema, jbyteArray table) {
    (void)self;
    char *name = (char *)read_bytes(env, schema, NULL);
    if (!name) return 0;
    char *selected = table ? (char *)read_bytes(env, table, NULL) : NULL;
    if (table && !selected) {
        sqlite3_free(name);
        return 0;
    }
    sqlite3_session *session = NULL;
    int rc = sqlite3session_create(DB(handle), name, &session);
    if (rc == SQLITE_OK) rc = sqlite3session_attach(session, selected);
    sqlite3_free(selected);
    sqlite3_free(name);
    if (rc != SQLITE_OK) {
        if (session) sqlite3session_delete(session);
        fail(env, "Cannot start SQLite session");
        return 0;
    }
    return (jlong)(intptr_t)session;
}

JNIEXPORT jbyteArray JNICALL API(nativeChanges)(JNIEnv *env, jobject self, jlong pointer, jint action) {
    (void)self;
    sqlite3_session *session = (sqlite3_session *)(intptr_t)pointer;
    if (action == 2) {
        sqlite3session_delete(session);
        return NULL;
    }
    int size = 0;
    void *output = NULL;
    int rc = action ? sqlite3session_patchset(session, &size, &output) : sqlite3session_changeset(session, &size, &output);
    if (rc != SQLITE_OK) {
        fail(env, "Cannot read SQLite changes");
        return NULL;
    }
    jbyteArray result = bytes(env, output, size);
    sqlite3_free(output);
    return result;
}

static int filter_table(void *arg, const char *name) {
    Callback *fn = arg;
    Argument table = string_arg(name);
    return decision(fn->receiver, fn->id, 6, 1, &table, 0);
}

static int conflict(void *arg, int reason, sqlite3_changeset_iter *iterator) {
    (void)iterator;
    Callback *fn = arg;
    if (!fn->id) return SQLITE_CHANGESET_ABORT;
    Argument why = integer_arg(reason);
    return decision(fn->receiver, fn->id, 7, 1, &why, SQLITE_CHANGESET_ABORT);
}

JNIEXPORT jint JNICALL API(nativeApply)(JNIEnv *env, jobject self, jlong handle, jbyteArray changes,
                                        jint id, jboolean filter) {
    (void)self;
    int size;
    unsigned char *data = read_bytes(env, changes, &size);
    if (!data) return SQLITE_NOMEM;
    sqlite3 *db = DB(handle);
    Callback fn = {sqlite3_get_clientdata(db, "javascript"), id};
    const int result = sqlite3changeset_apply(db, size, data, filter ? filter_table : NULL, conflict, &fn);
    sqlite3_free(data);
    return result;
}

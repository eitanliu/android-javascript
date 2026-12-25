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

static _Thread_local sqlite3 *deserializing;

static int authorize(void *ctx, int action, const char *a, const char *b, const char *schema, const char *cause) {
    (void)schema;
    (void)cause;
    // 附加文件和 VACUUM INTO 会绕开会话的目录授权。临时数据由编译选项留在内存中。
    if (action == SQLITE_ATTACH && (!a || strcmp(a, ":memory:") != 0)) {
        // sqlite3_deserialize 内部通过 ATTACH x 重开内存库，仅在该次调用栈上允许。
        if (!deserializing || ctx != deserializing || !a || strcmp(a, "x") != 0) return SQLITE_DENY;
    }
    if (action == SQLITE_PRAGMA && b && a &&
        (!sqlite3_stricmp(a, "temp_store_directory") || !sqlite3_stricmp(a, "data_store_directory"))) return SQLITE_DENY;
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

JNIEXPORT jlong JNICALL API(nativeOpen)(JNIEnv *env, jobject self, jint fd, jint flags, jint timeout, jlong handle) {
    (void)self;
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

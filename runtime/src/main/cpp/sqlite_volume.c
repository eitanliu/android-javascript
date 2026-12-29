#include "sqlite_volume.h"
#include <limits.h>
#include <stdatomic.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

// SQLite 的 :memory: 不提供文件 WAL。内存卷的命名文件使用独立 VFS，主库、日志、索引均不落到宿主磁盘。
typedef struct {
    unsigned char *data;
    sqlite3_int64 size;
    sqlite3_int64 capacity;
    int exists;
} Image;

typedef struct Volume Volume;
typedef struct Handle Handle;
struct Handle {
    sqlite3_file base;
    Image *image;
    Volume *volume;
    Handle *next;
    int readonly;
    int level;
    int mapped;
    int locks[SQLITE_SHM_NLOCK];
};

struct Volume {
    sqlite3_vfs base;
    char name[48];
    int refs;
    int dirty;
    Image db, journal, wal;
    Handle *handles;
    void **pages;
    int count;
    int page_size;
};

static Image *find_image(Volume *v, const char *name) {
    if (!name) return NULL;
    if (!strcmp(name, "volume.db")) return &v->db;
    if (!strcmp(name, "volume.db-journal")) return &v->journal;
    if (!strcmp(name, "volume.db-wal")) return &v->wal;
    return NULL;
}

static void clear_image(Image *image) {
    sqlite3_free(image->data);
    memset(image, 0, sizeof(*image));
}

static int resize(Image *image, sqlite3_int64 size) {
    if (size < 0 || (sqlite3_uint64)size > SIZE_MAX) return SQLITE_FULL;
    if (size > image->capacity) {
        unsigned char *data = sqlite3_realloc64(image->data, (sqlite3_uint64)size);
        if (!data) return SQLITE_NOMEM;
        image->data = data;
        image->capacity = size;
    }
    if (size > image->size) memset(image->data + image->size, 0, (size_t)(size - image->size));
    image->size = size;
    return SQLITE_OK;
}

static int read_image(sqlite3_file *file, void *output, int length, sqlite3_int64 offset) {
    const Image *image = ((Handle *)file)->image;
    if (offset < 0 || length < 0) return SQLITE_IOERR_READ;
    const sqlite3_int64 remaining = offset < image->size ? image->size - offset : 0;
    const int count = remaining > length ? length : (int)remaining;
    if (count) memcpy(output, image->data + offset, count);
    if (count == length) return SQLITE_OK;
    memset((unsigned char *)output + count, 0, length - count);
    return SQLITE_IOERR_SHORT_READ;
}

static int write_image(sqlite3_file *file, const void *input, int length, sqlite3_int64 offset) {
    Handle *h = (Handle *)file;
    if (h->readonly) return SQLITE_READONLY;
    if (offset < 0 || length < 0 || offset > INT64_MAX - length) return SQLITE_IOERR_WRITE;
    if (offset + length > h->image->size) {
        const int rc = resize(h->image, offset + length);
        if (rc) return rc;
    }
    if (length) memcpy(h->image->data + offset, input, length);
    h->volume->dirty = 1;
    return SQLITE_OK;
}

static int truncate_image(sqlite3_file *file, sqlite3_int64 size) {
    Handle *h = (Handle *)file;
    if (h->readonly) return SQLITE_READONLY;
    h->volume->dirty = 1;
    return resize(h->image, size);
}

static int image_size(sqlite3_file *file, sqlite3_int64 *size) {
    *size = ((Handle *)file)->image->size;
    return SQLITE_OK;
}

static int lock_image(sqlite3_file *file, int level) {
    Handle *h = (Handle *)file;
    for (Handle *p = h->volume->handles; p; p = p->next) {
        if (p == h || h->image != p->image || !p->level) continue;
        if (level == SQLITE_LOCK_EXCLUSIVE || p->level >= SQLITE_LOCK_PENDING ||
            (level >= SQLITE_LOCK_RESERVED && p->level >= SQLITE_LOCK_RESERVED)) return SQLITE_BUSY;
    }
    h->level = level;
    return SQLITE_OK;
}

static int unlock_image(sqlite3_file *file, int level) {
    ((Handle *)file)->level = level;
    return SQLITE_OK;
}

static int reserved(sqlite3_file *file, int *out) {
    Handle *h = (Handle *)file;
    *out = 0;
    for (Handle *p = h->volume->handles; p; p = p->next) {
        if (p->image == h->image && p->level >= SQLITE_LOCK_RESERVED) *out = 1;
    }
    return SQLITE_OK;
}

static int control(sqlite3_file *file, int op, void *arg) {
    if (op != SQLITE_FCNTL_LOCKSTATE) return SQLITE_NOTFOUND;
    *(int *)arg = ((Handle *)file)->level;
    return SQLITE_OK;
}

static int sync_image(sqlite3_file *file, int flags) {
    (void)file;
    (void)flags;
    return SQLITE_OK;
}

static int sector_size(sqlite3_file *file) {
    (void)file;
    return 4096;
}

static int capabilities(sqlite3_file *file) {
    (void)file;
    return 0;
}

static void clear_pages(Volume *v) {
    for (int index = 0; index < v->count; index++) sqlite3_free(v->pages[index]);
    sqlite3_free(v->pages);
    v->pages = NULL;
    v->count = 0;
}

static int map_page(sqlite3_file *file, int page, int bytes, int extend, void volatile **output) {
    Handle *h = (Handle *)file;
    Volume *v = h->volume;
    *output = NULL;
    if (page < 0 || page == INT_MAX || bytes <= 0 || (v->count && v->page_size != bytes))
        return SQLITE_IOERR_SHMMAP;
    h->mapped = 1;
    if (page >= v->count) {
        if (!extend) return SQLITE_OK;
        const sqlite3_uint64 count = (sqlite3_uint64)page + 1;
        void **pages = sqlite3_realloc64(v->pages, count * sizeof(*pages));
        if (!pages) return SQLITE_NOMEM;
        v->pages = pages;
        v->page_size = bytes;
        while (v->count <= page) {
            void *ptr = sqlite3_malloc(bytes);
            if (!ptr) return SQLITE_NOMEM;
            memset(ptr, 0, bytes);
            pages[v->count++] = ptr;
        }
    }
    *output = v->pages[page];
    return SQLITE_OK;
}

static int lock_page(sqlite3_file *file, int first, int count, int flags) {
    if (first < 0 || count <= 0 || first > SQLITE_SHM_NLOCK - count) return SQLITE_IOERR_SHMLOCK;
    Handle *h = (Handle *)file;
    const int locking = flags & SQLITE_SHM_LOCK;
    const int shared = flags & SQLITE_SHM_SHARED;
    if (locking) {
        for (Handle *p = h->volume->handles; p; p = p->next) {
            if (p == h) continue;
            for (int i = first; i < first + count; i++) {
                if (p->locks[i] && (!shared || p->locks[i] != SQLITE_SHM_SHARED)) return SQLITE_BUSY;
            }
        }
    }
    const int kind = shared ? SQLITE_SHM_SHARED : SQLITE_SHM_EXCLUSIVE;
    for (int i = first; i < first + count; i++) h->locks[i] = locking ? kind : 0;
    return SQLITE_OK;
}

static void barrier(sqlite3_file *file) {
    (void)file;
    atomic_thread_fence(memory_order_seq_cst);
}

static int unmap(sqlite3_file *file, int remove) {
    Handle *h = (Handle *)file;
    h->mapped = 0;
    memset(h->locks, 0, sizeof(h->locks));
    if (remove) {
        for (Handle *p = h->volume->handles; p; p = p->next) if (p->mapped) return SQLITE_OK;
        clear_pages(h->volume);
    }
    return SQLITE_OK;
}

static int close_image(sqlite3_file *file) {
    Handle *h = (Handle *)file;
    unmap(file, 0);
    Handle **next = &h->volume->handles;
    while (*next && *next != h) next = &(*next)->next;
    if (*next) *next = h->next;
    file->pMethods = NULL;
    return SQLITE_OK;
}

static const sqlite3_io_methods methods = {
    .iVersion = 2, .xClose = close_image, .xRead = read_image, .xWrite = write_image, .xTruncate = truncate_image,
    .xSync = sync_image, .xFileSize = image_size, .xLock = lock_image, .xUnlock = unlock_image,
    .xCheckReservedLock = reserved, .xFileControl = control, .xSectorSize = sector_size,
    .xDeviceCharacteristics = capabilities, .xShmMap = map_page, .xShmLock = lock_page,
    .xShmBarrier = barrier, .xShmUnmap = unmap
};

static int open_image(sqlite3_vfs *vfs, const char *key, sqlite3_file *file, int flags, int *actual) {
    Volume *v = (Volume *)vfs;
    Handle *h = (Handle *)file;
    memset(h, 0, sizeof(*h));
    Image *image = find_image(v, key);
    if (!image || (!image->exists && !(flags & SQLITE_OPEN_CREATE))) return SQLITE_CANTOPEN;
    image->exists = 1;
    h->image = image;
    h->volume = v;
    h->next = v->handles;
    h->readonly = flags & SQLITE_OPEN_READONLY;
    v->handles = h;
    file->pMethods = &methods;
    if (actual) *actual = flags;
    return SQLITE_OK;
}

static int delete_image(sqlite3_vfs *vfs, const char *key, int flush) {
    (void)flush;
    Volume *v = (Volume *)vfs;
    Image *image = find_image(v, key);
    if (!image || image == &v->db) return SQLITE_IOERR_DELETE;
    clear_image(image);
    if (image == &v->wal) v->dirty = 1;
    return SQLITE_OK;
}

static int access_image(sqlite3_vfs *vfs, const char *key, int mode, int *result) {
    (void)mode;
    Image *image = find_image((Volume *)vfs, key);
    *result = image && image->exists;
    return SQLITE_OK;
}

static int full_name(sqlite3_vfs *vfs, const char *key, int size, char *out) {
    (void)vfs;
    if (!key || size <= 0 || strlen(key) >= (size_t)size) return SQLITE_CANTOPEN;
    sqlite3_snprintf(size, out, "%s", key);
    return SQLITE_OK;
}

sqlite3_vfs *volume_create(unsigned char *initial, int length) {
    static _Atomic unsigned counter;
    sqlite3_vfs *base = sqlite3_vfs_find(NULL);
    Volume *v = sqlite3_malloc(sizeof(*v));
    if (!v || !base) {
        sqlite3_free(v);
        return NULL;
    }
    memset(v, 0, sizeof(*v));
    sqlite3_snprintf(sizeof(v->name), v->name, "js-volume-%u", atomic_fetch_add(&counter, 1));
    v->refs = 1;
    v->db = (Image){initial, length, length, 1};
    v->base = (sqlite3_vfs) {
        .iVersion = 2, .szOsFile = sizeof(Handle), .mxPathname = base->mxPathname, .zName = v->name,
        .xOpen = open_image, .xDelete = delete_image, .xAccess = access_image, .xFullPathname = full_name,
        .xRandomness = base->xRandomness, .xCurrentTime = base->xCurrentTime, .xSleep = base->xSleep,
        .xCurrentTimeInt64 = base->xCurrentTimeInt64
    };
    if (sqlite3_vfs_register(&v->base, 0) != SQLITE_OK) {
        sqlite3_free(v);
        return NULL;
    }
    return &v->base;
}

void volume_retain(sqlite3_vfs *vfs) {
    ((Volume *)vfs)->refs++;
}

int volume_changed(sqlite3_vfs *vfs) {
    Volume *v = (Volume *)vfs;
    const int dirty = v->dirty;
    v->dirty = 0;
    return dirty;
}

// 只在当前会话串行操作期间借用日志内容。空文件和已删除的日志需要分别交付。
int volume_wal(sqlite3_vfs *vfs, const unsigned char **data, sqlite3_int64 *size) {
    const Image *wal = &((Volume *)vfs)->wal;
    *data = wal->data;
    *size = wal->size;
    return wal->exists;
}

void volume_release(sqlite3_vfs *vfs) {
    Volume *v = (Volume *)vfs;
    if (--v->refs) return;
    sqlite3_vfs_unregister(vfs);
    clear_pages(v);
    clear_image(&v->db);
    clear_image(&v->journal);
    clear_image(&v->wal);
    sqlite3_free(v);
}

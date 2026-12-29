#pragma once

#include "sqlite3.h"

// 一个虚拟文件的所有连接都由同一会话串行调度。最后一次释放时注销 VFS。
sqlite3_vfs *volume_create(unsigned char *initial, int length);
void volume_retain(sqlite3_vfs *vfs);
void volume_release(sqlite3_vfs *vfs);
int volume_changed(sqlite3_vfs *vfs);
int volume_wal(sqlite3_vfs *vfs, const unsigned char **data, sqlite3_int64 *size);

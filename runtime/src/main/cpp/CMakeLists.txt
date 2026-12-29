cmake_minimum_required(VERSION 3.22)
project(android_jsruntime_platform LANGUAGES C)

add_library(sqlite_engine STATIC "${SQLITE_DIR}/sqlite3.c")
target_include_directories(sqlite_engine PUBLIC "${SQLITE_DIR}")
target_compile_definitions(sqlite_engine PUBLIC
        SQLITE_THREADSAFE=1 SQLITE_ENABLE_SESSION SQLITE_ENABLE_PREUPDATE_HOOK
        SQLITE_ENABLE_COLUMN_METADATA SQLITE_ENABLE_FTS5 SQLITE_ENABLE_RTREE
        SQLITE_DQS=0 SQLITE_OMIT_LOAD_EXTENSION SQLITE_TEMP_STORE=3)
target_compile_options(sqlite_engine PRIVATE -fvisibility=hidden -fstack-protector-strong)

add_library(${PROJECT_NAME} SHARED platform.c child.c terminal.c sqlite_bridge.c sqlite_volume.c)
set_source_files_properties(child.c PROPERTIES COMPILE_DEFINITIONS __ANDROID_UNAVAILABLE_SYMBOLS_ARE_WEAK__)
target_link_libraries(${PROJECT_NAME} PRIVATE sqlite_engine m)
target_compile_features(${PROJECT_NAME} PRIVATE c_std_11)
target_compile_options(${PROJECT_NAME} PRIVATE -Wall -Wextra -Werror -fvisibility=hidden -fstack-protector-strong)
target_link_options(${PROJECT_NAME} PRIVATE -Wl,--exclude-libs,ALL -Wl,-z,relro,-z,now -Wl,-z,max-page-size=16384)

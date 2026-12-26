cmake_minimum_required(VERSION 3.22)
project(android_jsruntime_platform LANGUAGES C)

add_library(${PROJECT_NAME} SHARED platform.c child.c terminal.c)
set_source_files_properties(child.c PROPERTIES COMPILE_DEFINITIONS __ANDROID_UNAVAILABLE_SYMBOLS_ARE_WEAK__)
target_compile_features(${PROJECT_NAME} PRIVATE c_std_11)
target_compile_options(${PROJECT_NAME} PRIVATE -Wall -Wextra -Werror -fvisibility=hidden -fstack-protector-strong)
target_link_options(${PROJECT_NAME} PRIVATE -Wl,--exclude-libs,ALL -Wl,-z,relro,-z,now -Wl,-z,max-page-size=16384)

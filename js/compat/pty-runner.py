"""测试只把新建的 PTY 文件描述符交给指定的 Node 入口，保留标准流的测试协议。"""
import fcntl
import os
import struct
import sys
import termios

master, slave = os.openpty()
try:
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
    for fd in (master, slave):
        os.set_inheritable(fd, True)
    os.environ["TEST_PTY_MASTER"] = str(master)
    os.environ["TEST_PTY_SLAVE"] = str(slave)
    os.execv(sys.argv[1], sys.argv[1:])
finally:
    os.close(master)
    os.close(slave)

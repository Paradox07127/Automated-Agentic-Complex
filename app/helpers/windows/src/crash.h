// ac-helper.exe's and efw.exe's report of a crash: a line on stderr (the shell's log) and, when that is a file, a minidump
// beside it; the newest three of each program stay.
#pragma once

// Before anything else in wmain. The exception still ends the process after the report, so Windows Error Reporting sees it.
// A fast fail (a broken heap, a stack cookie) ends the process without passing here.
// The dump is written by a second process of the program, started with the arguments this reads; there it does not return.
// A process cannot dump itself: with its other threads suspended, a lock one of them holds stops the writer for good.
// name starts the line and the dump's file name; extra appends to the line and gives the length it added, allocating nothing.
void crash_install(int argc, wchar_t** argv, const char* name, int (*extra)(char*) = nullptr);

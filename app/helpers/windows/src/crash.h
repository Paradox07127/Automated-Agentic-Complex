// What a crash of the helper leaves behind: one line on stderr, which the shell appends to helper.log, and, when
// stderr is a file, a small minidump beside it (the newest three are kept).
#pragma once

// Before anything else in wmain.
void crash_install();
// The op the calling thread works for, named in a crash's line; nullptr for none. op outlives the thread's work (an
// op table name).
void crash_set_op(const char* op);
const char* crash_op();
// The replay's switch AC_HELPER_FAULT=<op>[:<kind>]: as a request of op starts on its thread, it faults there; kind is
// access_violation (the default), uia (an access violation in work on the UIA thread), invalid_parameter, purecall or
// throw (an exception no handler catches).
void crash_probe(const char* op);

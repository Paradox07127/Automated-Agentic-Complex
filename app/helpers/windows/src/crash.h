// A crash leaves a line on stderr (helper.log) and, when that is a file, a minidump beside it; the newest three stay.
#pragma once

// Before anything else in wmain.
void crash_install(int argc, wchar_t** argv);
// The op named in a crash's line, from the op table; nullptr for none.
void crash_set_op(const char* op);
const char* crash_op();
// The replay's switch AC_HELPER_FAULT=<op>: as a request of op starts on its thread, it faults there.
void crash_probe(const char* op);

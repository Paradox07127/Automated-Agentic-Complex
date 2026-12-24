# Which tool a chat picks for work

`run.py` gives a real model the texts of the work, schedule, reminder and file tools as the product sends them, and scores the first tool it picks for each sentence of `cases.jsonl`: a chat, a small question, a file, a folder, a coding engine by name, a change to running work, progress, stop, going on, two pieces of work, an answer and an approval.

It measures the choice alone. It does not run the tool, does not use a character's persona, and gives the model all the tools at once instead of loading the rare ones on demand. It is not part of the test suites: each run costs model calls.

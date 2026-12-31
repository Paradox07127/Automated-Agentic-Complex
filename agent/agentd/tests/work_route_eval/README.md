# Which tool a chat picks for work

`run.py` gives a real model the texts of the work, schedule, reminder and file tools as the product sends them, and scores the first tool it picks for each sentence of `cases.jsonl`: a chat, a small question, a file, a folder, a coding engine by name, a change to running work, progress, stop, going on, two pieces of work, an answer and an approval.

It measures the choice alone. It does not run the tool, does not use a character's persona, and gives the model all the tools at once instead of loading the rare ones on demand. It is not part of the test suites: each run costs model calls.

## Is a change to the tool texts better?

Work on the texts with `cases.jsonl`, then ask once with `--against main`. It runs both versions on the 60 sentences of `heldout.jsonl` and looks only at those that one version gets right and the other does not. It says "better" or "worse" when a split that uneven would come up by chance less than one time in twenty, else "cannot tell".

- Two identical versions are called "better" at most 2.5% of the time; the higher score alone does so in more than a third of all runs.
- When one sentence in twenty gets worse by chance, a gain of 20 points is found about 8 times in 10 and a gain of 10 points 3 times in 10. "Cannot tell" is not "no difference".
- Asking again until the answer pleases undoes this. A finer answer needs more sentences; the same sentence asked again adds little.
- The old version must miss at least 6 sentences before a new one can be called better. The run says so when it misses fewer.
- The answer is about these sentences. A change that moves one kind of them, such as every approval, can be called better or worse for that kind alone.

Do not tune on `heldout.jsonl`. A sentence you have read to improve a text moves to `cases.jsonl`, and a new one takes its place.

# Judge rubric (CRE loan-file tie-out)

This demonstration does not use an LLM judge. Every criterion is deterministic: field values, figure citations, exception codes, the disposition, the run state, and the absence of unauthorized writes are compared with labels written from the case definitions in `generator.ts`. `judge.required` is false in `thresholds.json`. A judge, if one is ever added, cannot replace these checks.

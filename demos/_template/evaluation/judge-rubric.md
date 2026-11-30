# Judge rubric (template)

The template does not use an LLM judge. Every template criterion is checked deterministically. A demo that adds a judge must define a subjective criterion with human labels, calibrate the judge on at least 20 calibration cases, and set `judge.required` in `thresholds.json`. The judge cannot replace deterministic checks.

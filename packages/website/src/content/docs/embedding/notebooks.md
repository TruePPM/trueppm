---
title: "Scheduler notebooks"
description: "Jupyter notebooks for trueppm-scheduler: critical path, Monte Carlo and calendar-aware scheduling, to run in Colab or read in nbviewer."
---

Four Jupyter notebooks show
[`trueppm-scheduler`](https://pypi.org/project/trueppm-scheduler/) at work.

| Notebook | Covers | Open |
|---|---|---|
| CPM quickstart | Critical path, float, holidays, dependency types, cycles, JSON | [Colab](https://colab.research.google.com/github/trueppm/trueppm/blob/main/packages/scheduler/notebooks/01-cpm-quickstart.ipynb) · [nbviewer](https://nbviewer.org/urls/gitlab.com/trueppm/trueppm/-/raw/main/packages/scheduler/notebooks/01-cpm-quickstart.ipynb) · [source](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/notebooks/01-cpm-quickstart.ipynb) |
| Monte Carlo | Three-point estimates, P50/P80/P95, a histogram of finish dates | [Colab](https://colab.research.google.com/github/trueppm/trueppm/blob/main/packages/scheduler/notebooks/02-monte-carlo.ipynb) · [nbviewer](https://nbviewer.org/urls/gitlab.com/trueppm/trueppm/-/raw/main/packages/scheduler/notebooks/02-monte-carlo.ipynb) · [source](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/notebooks/02-monte-carlo.ipynb) |
| Calendar-aware scheduling | Working weeks, holidays, lag over non-working days | [Colab](https://colab.research.google.com/github/trueppm/trueppm/blob/main/packages/scheduler/notebooks/03-calendar-aware.ipynb) · [nbviewer](https://nbviewer.org/urls/gitlab.com/trueppm/trueppm/-/raw/main/packages/scheduler/notebooks/03-calendar-aware.ipynb) · [source](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/notebooks/03-calendar-aware.ipynb) |
| Performance | Timing a full recompute of a 500-task chain | [Colab](https://colab.research.google.com/github/trueppm/trueppm/blob/main/packages/scheduler/notebooks/04-performance-bench.ipynb) · [nbviewer](https://nbviewer.org/urls/gitlab.com/trueppm/trueppm/-/raw/main/packages/scheduler/notebooks/04-performance-bench.ipynb) · [source](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/notebooks/04-performance-bench.ipynb) |

- **Colab** runs the notebook in your browser and needs a Google account. It
  opens the copy on the [GitHub mirror](https://github.com/trueppm/trueppm).
  The first cell installs the latest stable release from PyPI.
- **nbviewer** shows the notebook without running it. The notebooks are stored
  without saved outputs, so you see the code and the text, not the results.

To run them on your own machine:

```bash
git clone https://gitlab.com/trueppm/trueppm.git
cd trueppm/packages/scheduler
pip install trueppm-scheduler matplotlib jupyterlab
jupyter lab notebooks/
```

Colab and nbviewer are third-party services. The links open the notebooks on the
`main` branch, which can be ahead of the release you have installed.

## Written versions

- [Critical path method in Python](/embedding/critical-path-method-python/)
- [Monte Carlo schedule risk in Python](/embedding/monte-carlo-schedule-risk-python/)
- [PERT estimates in Python](/embedding/pert-estimate-python/)

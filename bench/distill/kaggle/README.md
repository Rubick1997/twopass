# Running the notebook on Kaggle from the command line

Both the dataset and the kernel are **private** (`kaggle datasets create` without `-u`; `is_private: true`).
Auth: a Kaggle API token (`KGAT_…`) in `.env` as `KAGGLE_TOKEN`, passed to the CLI as `KAGGLE_API_TOKEN`.

```bash
# dataset: a folder with dataset-metadata.json, llm-labels.csv, llm-labels.sonnet.csv
kaggle datasets create -p <folder>              # first time
kaggle datasets version -p <folder> -m "…"      # later
# kernel: a folder with kernel-metadata.json and notebooks/kaggle-finetune.ipynb
kaggle kernels push -p <folder> --accelerator NvidiaTeslaT4
kaggle kernels status rustamkolumbayev1/twopass-distill-finetune
kaggle kernels output rustamkolumbayev1/twopass-distill-finetune -p <out>
```

Kaggle Secrets cannot be set through the API, so a CLI run does not push to the HF Hub (no `HF_TOKEN` in the
session). The models come back through `kernels output`.

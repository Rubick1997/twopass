# %% [markdown]
# # TwoPass distilled tier: fine-tune ModernBERT-base on LLM labels (Banking77)
#
# Trains the same encoder three times with identical settings, each on a different label source:
#
# | Run | Labels | Why |
# |---|---|---|
# | `haiku` | Claude Haiku 5.5's answers (via the Anthropic API) | the distilled student |
# | `gold` | Banking77's own labels for the same 3,000 rows | control: the cost of LLM labels |
# | `sonnet` | Claude Sonnet 5.5's answers (only if `llm-labels.sonnet.csv` is in the dataset) | does a better teacher make a better student? |
#
# The students never see gold labels: early stopping uses a 10% split of the run's own labels. Gold is only
# reported next to it. Test rows are not in this notebook; the students are scored in Node (TwoPass repo).
#
# **How to run on Kaggle (one click after setup):**
# 1. Add the private dataset holding `llm-labels.csv` (and `llm-labels.sonnet.csv` if it exists) as input.
# 2. Settings → Accelerator: **GPU T4** (recent PyTorch builds no longer support the P100).
# 3. Add-ons → Secrets: `HF_TOKEN` with write access. Without it, nothing is pushed; the models stay in
#    `/kaggle/working` for download.
# 4. Run All (or push it as a private kernel with the Kaggle CLI: see bench/distill/kaggle/). Each run is an ONNX export in transformers.js layout (`onnx/model.onnx`, `model_quantized.onnx` (int8),
#    `model_fp16.onnx`), checked against PyTorch on 200 rows, and pushed to a **private** HF repo.

# %%
# Pinned versions. optimum-onnx 0.1.0 (the ONNX exporter) needs transformers < 4.58 and optimum 2.1.x.
# Torch is Kaggle's preinstalled build (reinstalling it is slow and can drop the GPU's CUDA build); its version is logged below.
import subprocess
import sys

PINS = [
    'transformers==4.57.6',
    'optimum==2.1.0',
    'optimum-onnx[onnxruntime]==0.1.0',
    'onnxruntime==1.23.2',
    'onnx==1.19.1',
    'accelerate==1.10.1',
    'scikit-learn',
    'pandas',
    'huggingface_hub>=0.34,<1.0',
]
# Kaggle's image ships diffusers, which needs huggingface_hub >= 1.32 and breaks on import once transformers 4.57's
# huggingface_hub < 1.0 is installed (transformers imports it when present). Nothing here uses it.
subprocess.check_call([sys.executable, '-m', 'pip', 'uninstall', '-y', '-q', 'diffusers'])
subprocess.check_call([sys.executable, '-m', 'pip', 'install', '-q', *PINS])

# %%
import json
import os
import platform
import random
import shutil
import time
from pathlib import Path

import numpy as np
import pandas as pd
import torch

SMOKE = os.environ.get('DISTILL_SMOKE') == '1'  # local CPU check: a few rows, a few steps, no push
KAGGLE_INPUT = Path('/kaggle/input')
DATA_DIR = next((p.parent for p in KAGGLE_INPUT.rglob('llm-labels.csv')), None) if KAGGLE_INPUT.exists() else None
DATA_DIR = DATA_DIR or Path(os.environ.get('DISTILL_DATA', 'bench/distill'))
OUT_DIR = Path('/kaggle/working') if Path('/kaggle/working').exists() else Path(os.environ.get('DISTILL_OUT', 'distill-out'))
OUT_DIR.mkdir(parents=True, exist_ok=True)

ENCODER = 'answerdotai/ModernBERT-base'
SEED = 42
MAX_LEN = 64  # Banking77 messages are short; the longest is under 100 tokens
EPOCHS = 1 if SMOKE else 10
PATIENCE = 2
LR = 5e-5
BATCH = 32
AGREEMENT_ROWS = 16 if SMOKE else 200
HF_USER = 'Rubick1997'

RUNS = [
    ('haiku', 'llm-labels.csv', 'llm_label', 'Claude Haiku 5.5 (claude-haiku-5-5), called through the Anthropic API (Message Batches)'),
    ('gold', 'llm-labels.csv', 'gold_label', 'Banking77 gold labels (control run)'),
    ('sonnet', 'llm-labels.sonnet.csv', 'llm_label', 'Claude Sonnet 5.5 (claude-sonnet-5-5), called through the Anthropic API (Message Batches)'),
]
RUNS = [r for r in RUNS if (DATA_DIR / r[1]).exists()]
print('data:', DATA_DIR, '| out:', OUT_DIR, '| runs:', [r[0] for r in RUNS], '| smoke:', SMOKE)


def set_seed(seed: int) -> None:
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    torch.cuda.manual_seed_all(seed)


# %%
from sklearn.model_selection import train_test_split
from transformers import (
    AutoModelForSequenceClassification,
    AutoTokenizer,
    DataCollatorWithPadding,
    EarlyStoppingCallback,
    Trainer,
    TrainingArguments,
)
from transformers import __version__ as transformers_version

base = pd.read_csv(DATA_DIR / 'llm-labels.csv', dtype=str, keep_default_na=False)
LABELS = sorted(set(base['gold_label']))
assert len(LABELS) == 77, f'expected 77 intents, got {len(LABELS)}'
label2id = {l: i for i, l in enumerate(LABELS)}
id2label = {i: l for l, i in label2id.items()}
tokenizer = AutoTokenizer.from_pretrained(ENCODER)
GPU = torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'none (CPU)'
print('GPU:', GPU, '| torch', torch.__version__, '| transformers', transformers_version)


class Rows(torch.utils.data.Dataset):
    def __init__(self, texts, labels):
        self.enc = tokenizer(list(texts), truncation=True, max_length=MAX_LEN)
        self.labels = [label2id[l] for l in labels]

    def __len__(self):
        return len(self.labels)

    def __getitem__(self, i):
        return {**{k: v[i] for k, v in self.enc.items()}, 'labels': self.labels[i]}


def split(df: pd.DataFrame, col: str):
    try:
        return train_test_split(df, test_size=0.1, random_state=SEED, stratify=df[col])
    except ValueError:  # an intent the teacher used only once cannot be stratified
        return train_test_split(df, test_size=0.1, random_state=SEED)


def train(name: str, file: str, col: str):
    set_seed(SEED)
    df = pd.read_csv(DATA_DIR / file, dtype=str, keep_default_na=False)
    df = df[df[col].isin(label2id)]  # drop rows the teacher left unlabelled (none in the Haiku run)
    if SMOKE:
        df = df.sample(n=min(96, len(df)), random_state=SEED)
    tr, va = split(df, col)
    model = AutoModelForSequenceClassification.from_pretrained(
        ENCODER, num_labels=len(LABELS), id2label=id2label, label2id=label2id, reference_compile=False
    )
    out = OUT_DIR / f'checkpoints-{name}'
    args = TrainingArguments(
        output_dir=str(out),
        eval_strategy='epoch',
        save_strategy='epoch',
        load_best_model_at_end=True,
        metric_for_best_model='accuracy',
        greater_is_better=True,
        save_total_limit=1,
        num_train_epochs=EPOCHS,
        max_steps=3 if SMOKE else -1,
        learning_rate=LR,
        per_device_train_batch_size=BATCH,
        per_device_eval_batch_size=128,
        warmup_ratio=0.1,
        weight_decay=0.01,
        fp16=torch.cuda.is_available(),
        seed=SEED,
        data_seed=SEED,
        report_to='none',
        logging_steps=50,
    )

    def metrics(p):
        return {'accuracy': float((p.predictions.argmax(-1) == p.label_ids).mean())}

    trainer = Trainer(
        model=model,
        args=args,
        train_dataset=Rows(tr['text'], tr[col]),
        eval_dataset=Rows(va['text'], va[col]),
        data_collator=DataCollatorWithPadding(tokenizer),
        compute_metrics=metrics,
        callbacks=[EarlyStoppingCallback(early_stopping_patience=PATIENCE)],
    )
    t0 = time.time()
    trainer.train()
    seconds = time.time() - t0
    pred = trainer.predict(Rows(va['text'], va[col])).predictions.argmax(-1)
    model_dir = OUT_DIR / f'model-{name}'
    trainer.save_model(str(model_dir))
    tokenizer.save_pretrained(str(model_dir))
    best_checkpoint = trainer.state.best_model_checkpoint
    shutil.rmtree(out, ignore_errors=True)  # checkpoints hold optimizer state (~1.2 GB); the best model is saved above
    epochs_run = max((h.get('epoch', 0) for h in trainer.state.log_history), default=0)
    return {
        'run': name,
        'label_column': col,
        'train_rows': len(tr),
        'val_rows': len(va),
        'val_accuracy_vs_training_labels': float((pred == np.array([label2id[l] for l in va[col]])).mean()),
        'val_accuracy_vs_gold': float((pred == np.array([label2id[l] for l in va['gold_label']])).mean()),
        'train_seconds': round(seconds, 1),
        'epochs_run': epochs_run,
        'best_checkpoint': best_checkpoint,
        'model_dir': str(model_dir),
        'val_texts': list(va['text']),
    }


# %%
import onnxruntime as ort
from onnxruntime.quantization import QuantType, quantize_dynamic
from onnxruntime.transformers.float16 import convert_float_to_float16
import onnx
from optimum.onnxruntime import ORTModelForSequenceClassification


def mb(p: Path) -> float:
    return round(sum(f.stat().st_size for f in ([p] if p.is_file() else p.rglob('*')) if f.is_file()) / 1e6, 1)


def export(result: dict) -> dict:
    """ONNX in transformers.js layout, plus int8 and fp16 variants, checked against PyTorch."""
    model_dir = Path(result['model_dir'])
    onnx_dir = model_dir / 'onnx'
    tmp = OUT_DIR / f'export-{result["run"]}'
    ORTModelForSequenceClassification.from_pretrained(str(model_dir), export=True).save_pretrained(str(tmp))
    onnx_dir.mkdir(exist_ok=True)
    fp32 = onnx_dir / 'model.onnx'
    (tmp / 'model.onnx').replace(fp32)
    int8 = onnx_dir / 'model_quantized.onnx'  # transformers.js dtype 'q8'
    quantize_dynamic(str(fp32), str(int8), weight_type=QuantType.QInt8, per_channel=True, reduce_range=False)
    fp16 = onnx_dir / 'model_fp16.onnx'
    onnx.save(convert_float_to_float16(onnx.load(str(fp32)), keep_io_types=True), str(fp16))

    # Agreement with PyTorch on rows the model did not train on (the validation split), CPU.
    texts = result['val_texts'][:AGREEMENT_ROWS]
    pt = AutoModelForSequenceClassification.from_pretrained(str(model_dir), reference_compile=False).eval()
    enc = tokenizer(texts, truncation=True, max_length=MAX_LEN, padding=True, return_tensors='pt')
    with torch.no_grad():
        ref = torch.softmax(pt(**enc).logits, -1).numpy()
    feeds_np = {k: v.numpy().astype(np.int64) for k, v in enc.items()}
    agreement = {}
    for tag, path in [('fp32', fp32), ('int8', int8), ('fp16', fp16)]:
        sess = ort.InferenceSession(str(path), providers=['CPUExecutionProvider'])
        names = {i.name for i in sess.get_inputs()}
        logits = sess.run(None, {k: v for k, v in feeds_np.items() if k in names})[0]
        probs = np.exp(logits - logits.max(-1, keepdims=True))
        probs /= probs.sum(-1, keepdims=True)
        agreement[tag] = {
            'top1_agreement': float((probs.argmax(-1) == ref.argmax(-1)).mean()),
            'max_abs_prob_diff': float(np.abs(probs - ref).max()),
            'size_mb': mb(path),
        }
    serve = next((t for t in ('int8', 'fp16') if agreement[t]['top1_agreement'] >= 0.99), 'fp32')
    for p in tmp.glob('*'):
        p.unlink()
    tmp.rmdir()
    return {**result, 'onnx': agreement, 'serve_dtype': serve, 'pytorch_size_mb': mb(model_dir / 'model.safetensors')}


# %%
results = []
for name, file, col, source in RUNS:
    print(f'\n=== {name}: {col} from {file} ===')
    r = export(train(name, file, col))
    r['label_source'] = source
    results.append(r)
    print({k: v for k, v in r.items() if k not in ('val_texts',)})

# %%
from huggingface_hub import HfApi

CARD = """---
license: apache-2.0
base_model: answerdotai/ModernBERT-base
datasets:
- PolyAI/banking77
pipeline_tag: text-classification
library_name: transformers.js
tags: [banking77, intent-classification, distillation, onnx]
---

# {repo}

ModernBERT-base fine-tuned for Banking77 intent classification (77 intents) as part of the TwoPass
distillation experiment: how much accuracy, money and latency each step away from calling an LLM per request costs.

- **Training data:** 3,000 Banking77 train rows (stratified by intent, seed 2026), excluding the rows used to calibrate
  TwoPass and its CI slice. Row IDs: `bench/distill/distill-rows.json` in the TwoPass repo.
- **Label source:** {source}. {gold_note}
- **Training:** {epochs} epoch(s) (early stopping on a 10% split of the same labels, patience {patience}), lr {lr}, batch {batch},
  max length {max_len}, seed {seed}. Validation accuracy against the training labels {val_train:.1%}; against gold {val_gold:.1%}.
- **Files:** PyTorch weights, and ONNX for transformers.js: `onnx/model.onnx` (fp32), `onnx/model_quantized.onnx` (int8, dynamic),
  `onnx/model_fp16.onnx`. Top-1 agreement with PyTorch on {n} held-out rows: fp32 {a32:.1%}, int8 {a8:.1%}, fp16 {a16:.1%}.
  Recommended for serving: **{serve}**.
- **Intended use:** research and benchmarking of the TwoPass tiers. Not for decisions about real customers.
- **License:** Apache-2.0 (as ModernBERT). Banking77 is CC-BY-4.0 (PolyAI).
"""

token = None
try:
    from kaggle_secrets import UserSecretsClient

    token = UserSecretsClient().get_secret('HF_TOKEN')
except Exception:
    token = os.environ.get('HF_TOKEN')

for r in results:
    repo = f'{HF_USER}/twopass-banking77-modernbert-{r["run"]}-labels'
    r['hf_repo'] = repo
    gold_note = (
        'These are the dataset\'s own labels; this is the control run.'
        if r['run'] == 'gold'
        else 'The LLM labelled each message with the TwoPass writer prompt; gold labels were not used in training or early stopping.'
    )
    o = r['onnx']
    card = CARD.format(
        repo=repo, source=r['label_source'], gold_note=gold_note, epochs=r['epochs_run'], patience=PATIENCE, lr=LR, batch=BATCH,
        max_len=MAX_LEN, seed=SEED, val_train=r['val_accuracy_vs_training_labels'], val_gold=r['val_accuracy_vs_gold'],
        n=AGREEMENT_ROWS, a32=o['fp32']['top1_agreement'], a8=o['int8']['top1_agreement'], a16=o['fp16']['top1_agreement'], serve=r['serve_dtype'],
    )
    Path(r['model_dir'], 'README.md').write_text(card)
    if SMOKE or not token:
        print(f'not pushing {repo} ({"smoke run" if SMOKE else "no HF_TOKEN secret"}); files in {r["model_dir"]}')
        continue
    api = HfApi(token=token)
    api.create_repo(repo, private=True, exist_ok=True)
    api.upload_folder(repo_id=repo, folder_path=r['model_dir'], commit_message='TwoPass distill: fine-tuned student')
    print(f'pushed https://huggingface.co/{repo} (private)')

# %%
summary = {
    'gpu': GPU,
    'python': platform.python_version(),
    'torch': torch.__version__,
    'transformers': transformers_version,
    'onnxruntime': ort.__version__,
    'encoder': ENCODER,
    'seed': SEED,
    'smoke': SMOKE,
    'runs': [{k: v for k, v in r.items() if k not in ('val_texts',)} for r in results],
}
(OUT_DIR / 'results.json').write_text(json.dumps(summary, indent=2))
print(json.dumps(summary, indent=2))
for r in summary['runs']:
    o = r['onnx']
    print(
        f"{r['run']}: trained {r['train_seconds']}s on {GPU}, val {r['val_accuracy_vs_training_labels']:.1%} (gold {r['val_accuracy_vs_gold']:.1%}); "
        f"PyTorch {r['pytorch_size_mb']} MB, ONNX fp32 {o['fp32']['size_mb']} MB, int8 {o['int8']['size_mb']} MB, fp16 {o['fp16']['size_mb']} MB; serve {r['serve_dtype']}"
    )

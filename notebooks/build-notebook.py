"""Builds notebooks/kaggle-finetune.ipynb from notebooks/kaggle-finetune.py (percent format: `# %%` code cells,
`# %% [markdown]` markdown cells). Edit the .py, then run: python3 notebooks/build-notebook.py. Stdlib only."""

import json
import re
from pathlib import Path

here = Path(__file__).parent
src = (here / 'kaggle-finetune.py').read_text()
cells = []
for chunk in re.split(r'^# %%', src, flags=re.M)[1:]:
    header, _, body = chunk.partition('\n')
    body = body.strip('\n')
    if header.strip() == '[markdown]':
        text = '\n'.join(line[2:] if line.startswith('# ') else line.lstrip('#') for line in body.splitlines())
        cells.append({'cell_type': 'markdown', 'metadata': {}, 'source': text.splitlines(keepends=True)})
    else:
        cells.append({'cell_type': 'code', 'metadata': {}, 'execution_count': None, 'outputs': [], 'source': body.splitlines(keepends=True)})

nb = {
    'cells': cells,
    'metadata': {
        'kernelspec': {'display_name': 'Python 3', 'language': 'python', 'name': 'python3'},
        'language_info': {'name': 'python'},
        'kaggle': {'accelerator': 'nvidiaTeslaT4', 'isInternetEnabled': True, 'isGpuEnabled': True},
    },
    'nbformat': 4,
    'nbformat_minor': 5,
}
(here / 'kaggle-finetune.ipynb').write_text(json.dumps(nb, indent=1) + '\n')
print(f'wrote notebooks/kaggle-finetune.ipynb ({len(cells)} cells)')

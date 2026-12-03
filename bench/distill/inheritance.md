# Label-noise inheritance

How much of the teacher's labelling error each student keeps. Banking77 test split; teachers' accuracy measured on the 3,000 distill rows they labelled.

## D: fine-tuned ModernBERT, haiku labels

- Across 77 intents, teacher label accuracy (train) vs student accuracy (test): Pearson **0.92**, Spearman 0.88.
- The student is wrong on 795 test rows. Haiku is also wrong on 538 of them (67.7%), and gives **the same wrong label on 363** (45.7%). On the other 257, Haiku was right.

| Intent (teacher's 5 worst) | Teacher on train | Student on test |
|---|---|---|
| get_physical_card | 0.0% (n=40) | 0.0% (n=40) |
| top_up_by_bank_transfer_charge | 10.0% (n=40) | 12.5% (n=40) |
| balance_not_updated_after_bank_transfer | 25.6% (n=39) | 42.5% (n=40) |
| order_physical_card | 27.5% (n=40) | 12.5% (n=40) |
| beneficiary_not_allowed | 35.0% (n=40) | 22.5% (n=40) |

## C: MiniLM + logistic regression, haiku labels

- Across 77 intents, teacher label accuracy (train) vs student accuracy (test): Pearson **0.92**, Spearman 0.86.
- The student is wrong on 687 test rows. Haiku is also wrong on 508 of them (73.9%), and gives **the same wrong label on 381** (55.5%). On the other 179, Haiku was right.

| Intent (teacher's 5 worst) | Teacher on train | Student on test |
|---|---|---|
| get_physical_card | 0.0% (n=40) | 0.0% (n=40) |
| top_up_by_bank_transfer_charge | 10.0% (n=40) | 15.0% (n=40) |
| balance_not_updated_after_bank_transfer | 25.6% (n=39) | 32.5% (n=40) |
| order_physical_card | 27.5% (n=40) | 17.5% (n=40) |
| beneficiary_not_allowed | 35.0% (n=40) | 22.5% (n=40) |

## D-sonnet: fine-tuned ModernBERT, sonnet labels

- Across 77 intents, teacher label accuracy (train) vs student accuracy (test): Pearson **0.92**, Spearman 0.74.
- The student is wrong on 610 test rows. Sonnet is also wrong on 408 of them (66.9%), and gives **the same wrong label on 298** (48.9%). On the other 202, Sonnet was right.

| Intent (teacher's 5 worst) | Teacher on train | Student on test |
|---|---|---|
| get_physical_card | 0.0% (n=40) | 0.0% (n=40) |
| top_up_by_bank_transfer_charge | 15.0% (n=40) | 17.5% (n=40) |
| beneficiary_not_allowed | 32.5% (n=40) | 20.0% (n=40) |
| topping_up_by_card | 35.9% (n=39) | 35.0% (n=40) |
| order_physical_card | 47.5% (n=40) | 42.5% (n=40) |

## C-sonnet: MiniLM + logistic regression, sonnet labels

- Across 77 intents, teacher label accuracy (train) vs student accuracy (test): Pearson **0.94**, Spearman 0.79.
- The student is wrong on 553 test rows. Sonnet is also wrong on 385 of them (69.6%), and gives **the same wrong label on 289** (52.3%). On the other 168, Sonnet was right.

| Intent (teacher's 5 worst) | Teacher on train | Student on test |
|---|---|---|
| get_physical_card | 0.0% (n=40) | 0.0% (n=40) |
| top_up_by_bank_transfer_charge | 15.0% (n=40) | 15.0% (n=40) |
| beneficiary_not_allowed | 32.5% (n=40) | 22.5% (n=40) |
| topping_up_by_card | 35.9% (n=39) | 35.0% (n=40) |
| order_physical_card | 47.5% (n=40) | 42.5% (n=40) |

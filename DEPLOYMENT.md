# Deployment and update handoff

## Release: itemwise shares and split notes

This update adds:
- Per-person whole-number shares for each item, initially 1, with +/− controls in manual and imported grocery splits. Selected people have at least 1 share; use the existing person-selection controls to exclude someone.
- Weighted item costs and proportional taxes/fees, including saved breakdowns and grocery summaries.
- One optional free-text note per expense/split, restored when editing and shown in expense details.

Item weights are stored as each item's `shares` map inside the existing structured `notes` JSON. Missing weights retain equal splitting for older records. User-entered text is stored separately in `Expense.split_note`, so changing split type does not erase it.

**Required migration:** `expenses.0008_expense_split_note`. Deploy the backend, migration, and rebuilt frontend together. No new environment variables or dependencies are required by this feature.

## Existing automatic deployment

Pushing to `main` triggers [.github/workflows/deploy-prod.yml](.github/workflows/deploy-prod.yml). It connects through the configured GitHub SSH secrets and runs:

```bash
bash /opt/splitwise/deploy.sh prod
```

[deploy.sh](deploy.sh) fetches and resets the deployment checkout to `origin/main`, builds changed frontend sources, attempts a production database snapshot, runs Django migrations, and restarts `splitwise_backend.service`.

Check the **Deploy to Production** GitHub Actions run for the pushed commit. A successful Git push alone does not prove deployment succeeded. The checkout must not contain local changes you need to keep: the deployment script uses `git reset --hard`. The snapshot is best effort; check its output and confirm a usable database backup before a manual deployment.

UAT uses branch `uat`, directory `/opt/splitwise-uat`, service `splitwise_backend_uat.service`, and `bash /opt/splitwise-uat/deploy.sh uat`. Pushing only to main does not update UAT.

## Manual update on the existing production host

Use this sequence if automatic deployment is unavailable, or if another user/agent has already pulled the new source. Run as the existing deployment user, using the existing server virtualenv and configuration.

**Do not pull first and rely on deploy.sh to detect frontend changes afterward.** Its comparison starts at the current local HEAD; an already-pulled update can be skipped when an older `frontend/dist` exists. The explicit build below avoids that.

Confirm `git status --short` is clean and resolve any local changes before proceeding. Record the old commit and ensure a successful backup; do not continue after a failed backup.

```bash
set -e
cd /opt/splitwise
git status --short
git rev-parse HEAD
bash backup/backup.sh predeploy
git switch main
git pull --ff-only origin main

# Always rebuild when using this manual sequence.
(
  cd frontend
  npm ci
  npm run build
)

# Add the note column before restarting code that uses it.
(
  cd backend
  ../.venv/bin/python manage.py migrate --noinput
  ../.venv/bin/python manage.py showmigrations expenses
  ../.venv/bin/python manage.py check
)

sudo systemctl restart splitwise_backend.service
sudo systemctl is-active splitwise_backend.service
sudo journalctl -u splitwise_backend.service -n 80 --no-pager
git rev-parse HEAD
```

The migration listing must show `[X] 0008_expense_split_note`. If the backup helper is not configured on this host, use the established database backup procedure before continuing. These instructions update an existing installation; do not run setup or data-seeding/reset scripts for this release. In particular, `sync.sh` does not build the frontend and is not a complete update path for this change.

## Verification and acceptance checks

Refresh the app after deployment (close and reopen the installed PWA if necessary). Confirm the deployed commit matches the intended main commit, the backend service is active, and the Actions run or manual deployment completed without errors.

1. Add a manual itemwise split with three people, one item costing 300, and charges of 60. Initial shares must show 1 each and totals of 120 each.
2. Increase the first person's shares to 2. With a 2:1:1 ratio, totals must become 180, 90, 90. Decrease back to 1 and check equal totals return.
3. Add a multiline note. There must be one note box for the whole split. Save, reopen, and check the shares, note, and expense-detail breakdown.
4. Edit the note, clear it, and switch split types: the note should follow the saved input. Notes render as plain text.
5. Repeat a weighted split and edit on a Blinkit or Swiggy order. Check the saved amounts and grocery summary match the ratio.
6. Open an older itemwise expense without weights: it must still split equally. Check excluded members are not charged for selected items.

Regression commands from the repository root, using the deployment/test virtualenv:

```bash
(
  cd backend
  ../.venv/bin/python manage.py test apps.expenses.test_itemized apps.expenses.test_grocery_summary apps.expenses.test_shares apps.expenses.test_swiggy_food --noinput --buffer
  ../.venv/bin/python manage.py makemigrations --check --dry-run
)
(
  cd frontend
  npm ci
  node --test src/utils/products.test.js
  npm run build
)
```

Before this handoff: 35 backend tests and 4 frontend tests passed; the frontend production build passed; migration consistency and Git whitespace checks passed. Backend tests ran with an available Django 5.2.17 environment, while `backend/requirements.txt` specifies Django 6.1. Re-run checks in the target environment. No live browser or production smoke test was performed as part of those local checks.

## Failure handling

- If migration fails, fix the database/permission issue and rerun it before starting the updated backend.
- If frontend files are stale, explicitly rebuild with the commands above; a Git pull alone does not update the served bundle.
- If restart fails, inspect the service journal and verify the virtualenv, database, and migration state.
- Prefer a forward fix after weighted splits have been saved. Older application code does not understand item weights and may recalculate them equally if edited. Keep the additive note column and its data; reversing the migration deletes saved notes. Any rollback must account for new weighted records and should prevent editing them through old code.


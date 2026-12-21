"""Stamps the ?v= cache-bust suffix on local scripts and stylesheets with the
current time, so browsers fetch the new files after a deploy.

    python3 common/scripts/update_html_version.py            # rewrite the files
    python3 common/scripts/update_html_version.py --dry-run  # report only, write nothing

The daily GitHub job (deploy.yml) stamps and commits. Tests use --dry-run: a
test run that rewrote the stamps left local changes to the same lines the daily
job commits, so every pull afterwards conflicted.
"""
import os
import re
import sys
from datetime import datetime

new_v = datetime.now().strftime("%Y%m%d%H%M")
root_dir = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
dry_run = '--dry-run' in sys.argv[1:]

HTML_FILES = ['energy/index.html', 'frogid/index.html', 'bogong/index.html', 'christmas-beetle/index.html',
              'parkrun/index.html', 'parkrun-global/index.html', 'index.html']
HTML_PATTERNS = [r'((?:\.\.\/)?(?:common\/)?js/[a-zA-Z0-9_]+\.js)\?v=[0-9]+',
                 r'((?:\.\.\/)?(?:common\/)?[a-zA-Z0-9_]+\.css)\?v=[0-9]+']
JS_FILES = ['energy/js/energy_app.js', 'frogid/js/app.js', 'bogong/js/app.js', 'christmas-beetle/js/app.js']
JS_PATTERNS = [r'((?:\.\.\/)+common\/js/[a-zA-Z0-9_]+\.js)\?v=[0-9]+',
               r'(\.\/energy_[a-zA-Z0-9_]+\.js)\?v=[0-9]+']

total = 0
for files, patterns in ((HTML_FILES, HTML_PATTERNS), (JS_FILES, JS_PATTERNS)):
    for filename in files:
        filepath = os.path.join(root_dir, filename)
        if not os.path.exists(filepath):
            continue
        with open(filepath, 'r') as f:
            content = f.read()
        count = 0
        for pattern in patterns:
            content, n = re.subn(pattern, r'\g<1>?v=' + new_v, content)
            count += n
        total += count
        print(f"{filename}: {count} stamp(s)")
        if not dry_run:
            with open(filepath, 'w') as f:
                f.write(content)

print(f"{'Would stamp' if dry_run else 'Stamped'} {total} reference(s) with v={new_v}")

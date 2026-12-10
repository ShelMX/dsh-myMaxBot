#!/usr/bin/env python3
"""Сканер секретов для публикуемых репозиториев.

Правило (стандарт публикации репозиториев, раздел 7): в репозиторий не попадают токены,
строки подключения с паролем, приватные ключи и файлы секретов. Проверка — не
обещание, а этот скрипт: он смотрит содержимое по шаблонам, имена файлов и размер
дампов, печатает файл и строку, возвращает 1 при находке.

Запуск:
    python3 scripts/repo_secret_scan.py <каталог> [--quiet]

Проверка самой проверки: тесты лежат в tests/test_repo_secret_scan.py.
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

MAX_SCAN_BYTES = 2_000_000
SKIP_DIRS = {".git", "node_modules", "venv", ".venv", "__pycache__", "dist", "build", ".next"}

# Паттерны: имя, регулярка. Ловят значения, а не слова «token» в тексте.
CONTENT_RULES = [
    ("brevo-api-key", re.compile(r"xkeysib-[A-Za-z0-9]{16,}")),
    ("google-access-token", re.compile(r"ya29\.[A-Za-z0-9_\-]{20,}")),
    ("google-refresh-token", re.compile(r"1//[0-9A-Za-z_\-]{30,}")),
    ("github-token", re.compile(r"gh[pousr]_[A-Za-z0-9]{20,}")),
    ("openai-key", re.compile(r"sk-[A-Za-z0-9]{20,}")),
    ("telegram-bot-token", re.compile(r"\b\d{8,10}:[A-Za-z0-9_\-]{30,}")),
    ("bearer-literal", re.compile(r"Authorization:\s*Bearer\s+[A-Za-z0-9._\-]{20,}")),
    ("private-key", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("postgres-url-with-password", re.compile(r"postgres(?:ql)?://[^\s:@/]+:[^\s@/]+@")),
    ("aws-key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
]

# Файлы, которых в репозитории быть не должно.
NAME_RULES = [
    # `.env.example` — шаблон с пустыми значениями: он и должен лежать в репозитории.
    (re.compile(r"(^|/)\.env(?!\.example)(\.|$)"), "файл окружения с секретами"),
    (re.compile(r"\.(pem|key|p12|pfx)$"), "ключ или сертификат"),
    (re.compile(r"(^|/)id_(rsa|ed25519|ecdsa)$"), "приватный SSH-ключ"),
    (re.compile(r"(^|/)\.dsh/\.credentials\.yaml$"), "хранилище кредов DSH"),
    (re.compile(r"(^|/)api-token$"), "локальный API-токен"),
]

# Дампы БД: большой файл с расширением дампа — почти наверняка реальные данные.
DUMP_RULES = [(re.compile(r"\.(dump|sql|tar|tgz|zip)$"), 8_000_000)]

ALLOW_MARK = "secret-scan: ignore"


def scan_file(path: Path) -> list[str]:
    problems: list[str] = []
    try:
        if path.stat().st_size > MAX_SCAN_BYTES:
            for pattern, limit in DUMP_RULES:
                if pattern.search(path.name.lower()) and path.stat().st_size > limit:
                    problems.append(f"{path}: большой файл данных ({path.stat().st_size} Б) — в репозиторий не кладём")
                    return problems
            return problems
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError as exc:
        return [f"{path}: не читается ({type(exc).__name__})"]
    for number, line in enumerate(text.splitlines(), start=1):
        if ALLOW_MARK in line:
            continue
        for name, pattern in CONTENT_RULES:
            if pattern.search(line):
                problems.append(f"{path}:{number}: похоже на секрет ({name})")
    return problems


def scan_tree(root: Path) -> list[str]:
    problems: list[str] = []
    for path in sorted(root.rglob("*")):
        if any(part in SKIP_DIRS for part in path.parts):
            continue
        if not path.is_file():
            continue
        rel = path.relative_to(root).as_posix()
        for pattern, why in NAME_RULES:
            if pattern.search(rel):
                problems.append(f"{rel}: {why}")
        problems.extend(scan_file(path))
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Сканер секретов для публикуемых репозиториев")
    parser.add_argument("root", help="каталог репозитория")
    parser.add_argument("--quiet", action="store_true", help="печатать только итог")
    args = parser.parse_args(argv)

    root = Path(args.root).expanduser().resolve()
    if not root.is_dir():
        print(f"нет каталога: {root}")
        return 2
    problems = scan_tree(root)
    if not problems:
        print(f"OK: секретов не найдено ({root})")
        return 0
    if not args.quiet:
        for line in problems:
            print(line)
    print(f"FAIL: находок {len(problems)} — репозиторий нельзя публиковать до исправления")
    return 1


if __name__ == "__main__":
    sys.exit(main())

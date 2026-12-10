# dsh-myMaxBot

Мост между мессенджером MAX и тредом Агента в DeepSeek Harness: бот принимает сообщения в MAX и возвращает ответ Агента в тот же чат.

[![ci](https://github.com/ShelMX/dsh-myMaxBot/actions/workflows/ci.yml/badge.svg)](https://github.com/ShelMX/dsh-myMaxBot/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/ShelMX/dsh-myMaxBot)](https://github.com/ShelMX/dsh-myMaxBot/releases)
[![license](https://img.shields.io/badge/license-MIT%20%2F%20CC%20BY%204.0-blue)](LICENSE)

Русский · [English](README.en.md) · [中文](README.zh.md)

## Содержание

1. [Статус и платформы](#статус-и-платформы)
2. [Возможности](#возможности)
3. [Схема](#схема)
4. [Установка](#установка)
5. [Настройка](#настройка)
6. [Зависимости](#зависимости)
7. [Безопасность](#безопасность)
8. [Разработка](#разработка)
9. [Выпуски](#выпуски)
10. [Ограничения](#ограничения)
11. [Лицензия](#лицензия)

## Статус и платформы

| Параметр | Значение |
|---|---|
| Состояние | принят владельцем, публикуется |
| ОС | Ubuntu 24.04, macOS |
| DSH | плагинный профиль `web` или `desktop`; проверено на 0.1.1-rc.2 |
| Рантайм | Node.js ≥ 22.15 (CI — Node 24) |
| Данные | локально: `~/.dsh/maxbot` (состояние, журнал, `inbox`) |
| Порты | `127.0.0.1:8010` (`conn-api`), `127.0.0.1:8090` (`conn-mcp`) |

## Возможности

| Возможность | Что делает | Лимит |
|---|---|---|
| Тред на пользователя | у каждого диалога MAX свой тред DSH; карта хранится в `state.json`, `/rethread` сбрасывает только свой | — |
| Маска имени треда | `threadMask`: `{messenger}`, `{bot}`, `{user}`; неизвестный плейсхолдер остаётся как есть | 200 символов |
| Страница настроек | транспорт, адреса, токен коннектора, подключение MAX, каталог, маска, права, таймауты — на странице плагина | — |
| Два транспорта | MCP для `edit_message`/`delete_message`, прямой вызов `conn-api` для остальных операций; `auto`/`mcp`/`direct` | 3 сбоя до отката |
| Форматирование | входящий `markup` → markdown; ответ уходит как `markdown` и режется по абзацам | 3500 символов по умолчанию |
| Команды | `/help`, `/model`, `/vision`, `/rethread`, `/compress`, `/plan`, `/goal`, `/subagent` | — |
| Очередь | новые сообщения ждут ход; у каждого карточки «Форсировать» / «Удалить» | — |
| Вложения | фото, документы, голос и видео сохраняются в `inbox`; исходящие карточки — из `present` | — |
| Кнопки | инструмент `max_send_buttons`: `callback`, `message`, `link`, `clipboard` | 30 рядов × 7 кнопок |
| Переполнение контекста | один раз продолжает в новом треде по маске и переотправляет сообщение | одна попытка |
| Права | `owner` получает админские команды, `allowlist` — кто может писать; пусто — legacy `allowed` | 200 id |

## Схема

Не применимо, потому что у плагина нет своего экрана: настройки живут на странице плагина в DSH. Поток сообщения описан в [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Установка

```bash
# 1. в реестре dsh-myConnects должно быть подключение MAX с токеном бота
python3 ~/.dsh/conn/venv/bin/python ~/.dsh/conn/app/server/connctl.py list

# 2. плагин в профиль (по умолчанию web; desktop — DSH_PROFILE=desktop)
git clone https://github.com/ShelMX/dsh-myMaxBot.git
cd dsh-myMaxBot
bash install.sh

# 3. перезапустите DSH: Desktop — приложение, web — служба
```

Полный протокол — [`AGENTS.md`](AGENTS.md); все параметры — [`docs/CONFIG.md`](docs/CONFIG.md).

## Настройка

| Параметр | По умолчанию | Смысл |
|---|---|---|
| `connection` | `LuckAI` | метка подключения MAX в реестре коннектора |
| `transport` | `auto` | `auto` — проба MCP и откат, `mcp` — только MCP, `direct` — напрямую |
| `apiUrl` | `http://127.0.0.1:8010` | адрес `conn-api` |
| `mcpUrl` | `http://127.0.0.1:8090/mcp` | адрес MCP коннектора |
| `tokenFile` | `~/.dsh/conn/api-token` | токен доступа к `conn-api` (не токен бота) |
| `stateDir` | `~/.dsh/maxbot` | состояние, журнал, логи, `inbox` |
| `cwd` | `~/dsh-test` | каталог треда, если не задан `workspaceDir`; `~` раскрывается |
| `threadMask` | `({messenger}) {bot} - {user}` | маска имени нового треда |
| `owner` | — | `user_id` владельца: только он получает админские команды |
| `allowlist` | — (пусто) | кто может писать; пусто — действует `allowed` |

Значение `allowed` по умолчанию — фиктивное (`123456789`). В рабочем профиле задайте `owner` или `allowlist` явно **до** перезапуска: иначе бот не пустит владельца.

## Зависимости

| Имя | Зачем | Ссылка | Версия | Лицензия | Обязательность |
|---|---|---|---|---|---|
| `dsh-myConnects` | реестр подключений и `conn-api`/`conn-mcp` к MAX | https://github.com/ShelMX/dsh-myConnects | ≥ 0.11.1 | MIT | обязательна |
| Node.js | рантайм плагина | https://nodejs.org/ | ≥ 22.15 | MIT | обязательна |
| MAX Bot API | доставка сообщений через коннектор | https://dev.max.ru/docs-api | — | сервис | обязательна |

## Безопасность

- Токен бота живёт в зашифрованном реестре `dsh-myConnects`; плагин его не читает.
- `conn-api` и `conn-mcp` слушают только `127.0.0.1`; наружу порты не публикуются.
- Токен доступа к коннектору — файл `tokenFile` (по умолчанию `~/.dsh/conn/api-token`).
- MCP-запросы несут `x-conn-token`; токен читается на каждый запрос, в браузер не попадает.
- Секретов в репозитории нет; это проверяет `scripts/repo_secret_scan.py` и CI.
- Об уязвимости — по [`SECURITY.md`](SECURITY.md), не публичным issue.

## Разработка

```bash
node --test tests/*.test.mjs     # весь набор
node --check index.js client.js lib/*.mjs
python3 scripts/repo_secret_scan.py .
```

Гейты перед выпуском — «Стандарт оформления репозиториев» (воркспейс проекта,
`docs/REPO-STANDARD.md`), §9. Установка на чистой машине ещё не проверялась.

## Выпуски

[`CHANGELOG.md`](CHANGELOG.md) и [Releases](https://github.com/ShelMX/dsh-myMaxBot/releases).

## Ограничения

- **Речь:** голосовые приходят файлом в `inbox`, распознавания (STT) и синтеза (TTS) нет.
- Кнопки `open_app` и `request_*` не принимаются; сценарии нажатий задаёт отправитель.
- Транспорт — long polling; webhook не сделан (нужен публичный HTTPS).
- Проверено на Ubuntu 24.04 и macOS; другие ОС не проверялись.
- Установка с нуля по `AGENTS.md` на чистой машине ещё не прогонялась.

## Лицензия

MIT (code) / CC BY 4.0 (docs). Полный текст — [`LICENSE`](LICENSE).

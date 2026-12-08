# Проблема: API Минцифры и «curl: (60)»

**Статус:** действует  
**Касается:** `platform-api2.max.ru`, `api.vk.com`, `oauth.yandex.ru`  
**Симптом:** `curl: (60) SSL certificate problem: unable to get local issuer certificate`,
`<urlopen error [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed>`

## В чём дело

Эти домены подписаны корнем **Russian Trusted Root CA** (Минцифры). В хранилище macOS
(`/etc/ssl/cert.pem`, Keychain) этого корня нет, поэтому любая проверка TLS к ним падает
с кодом 60 — при живом токене, живом DNS и рабочей сети. На Debian та же картина, пока
корень не положен в системное хранилище.

Проверка, которая отличает это от прочих сетевых ошибок:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' --max-time 10 https://platform-api2.max.ru/me
# без токена и без нашего бандла: curl: (60) ... unable to get local issuer certificate
```

## Порядок действий

### 1. На машине, где работает коннектор

`install.sh` коннектора сам собирает бандл: системный (`/etc/ssl/cert.pem` на macOS,
`/etc/ssl/certs/ca-certificates.crt` на Debian) + публичные сертификаты из
`server/certs/*.pem`, и прописывает путь в `conn.json` → `caBundle`. Ничего вручную
собирать не нужно; повторная установка пересобирает бандл.

Проверка:

```bash
grep -c 'BEGIN CERT' ~/.dsh/conn/ca-bundle.pem        # ожидаем больше, чем в системном
curl --cacert ~/.dsh/conn/ca-bundle.pem -sS -o /dev/null -w '%{http_code}\n' \
  --max-time 10 https://platform-api2.max.ru/me       # 401 — цепочка проверяется
```

Затем в панели «Проверить» на подключении MAX (или
`~/.dsh/conn/venv/bin/python ~/.dsh/conn/app/server/connctl.py check "<метка>"`) — `HTTP 200`.

### 2. Если код зовёт MAX напрямую, без коннектора

- Node: `NODE_EXTRA_CA_CERTS=~/.dsh/conn/ca-bundle.pem node your.js`
- curl: `curl --cacert ~/.dsh/conn/ca-bundle.pem ...`
- Python `requests`: `verify='~/.dsh/conn/ca-bundle.pem'`

### 3. На сервере (Debian/Ubuntu)

```bash
sudo cp server/certs/russian-trusted-root.pem /usr/local/share/ca-certificates/russian-trusted-root.crt
sudo update-ca-certificates
```

После этого системный бандл содержит корень, и отдельный `caBundle` не нужен — но
коннектор всё равно соберёт свой, это не мешает.

## Чего не делать

- **Не перепечатывать PEM руками.** Один раз сертификат «собрали» правкой в чате — в
  base64 появилась посторонняя строка, и пошли ошибки `block type is not 01` и
  `certificate signature failure`. Сертификат копируется файлом или `base64 -d`, никогда
  не набирается заново.
- **Не отключать проверку TLS** (`-k`, `rejectUnauthorized: false`, `verify=False`): это
  лечит симптом и открывает подмену на всём пути.

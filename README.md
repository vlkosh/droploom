# droploom

Сервис публикации статических одностраничных HTML-артефактов. Аналог artifact-site, но без sandboxed iframe и жёсткого CSP: страницы отдаются как есть, поэтому корректно работают рекламные скрипты, cookies и `localStorage`.

- Node.js 22+, TypeScript, Fastify 5, zod.
- Хранение — обычная файловая система (`/data/public/<slug>/`).
- Атомарная публикация: staging-директория + `rename`, старая версия удаляется только после успешной подмены.
- Автоматическая инъекция рекламного сниппета в каждую `.html`-страницу перед `</body>`.
- Встроенный MCP-адаптер (stdio) для Cursor / Claude / других агентов.
- Один контейнер за Nginx Proxy Manager.

## Что уже сделано

Сервис реализован по ТЗ целиком и проверен локально (сборка + smoke-прогон). Ниже — фактическое состояние репозитория.

### Реализовано

| Блок | Где | Что есть |
| --- | --- | --- |
| HTTP-сервер | `src/server.ts` | Fastify 5, `trustProxy`; публичные `GET /health`, `GET /ads.txt`, `GET /:slug` (301), `GET /:slug/*`; защищённые `POST /api/publish`, `GET /api/artifacts`, `DELETE /api/artifacts/:slug`, `PUT /api/ad-snippet`, `PUT /api/ads-txt`. Авторизация — Bearer + `timingSafeEqual` по SHA-256, ошибки в формате `{ ok: false, error }` |
| Конфиг | `src/config.ts` | zod-валидация env (`HOST`, `PORT`, `PUBLIC_BASE_URL`, `PUBLISH_TOKEN`, `DATA_DIR`, `AD_SNIPPET_PATH`, `MAX_HTML_BYTES`); лимит тела запроса с запасом под JSON-экранирование |
| Публикация | `src/artifacts.ts` | `slug` `/^[a-z0-9-]{2,64}$/`, нормализация путей (запрет `..`, абсолютных путей, null-байтов, дублей), обязательный `index.html`, лимит `MAX_HTML_BYTES` (413), атомарная подмена через staging- и backup-директории + `rename`, полная замена старой версии, список с размером/датой/числом файлов, удаление |
| Отдача статики | `src/static.ts` | MIME-таблица (26 типов), `Cache-Control` 60 с для HTML и 86400 с для статики, `index.html` для каталогов, защита от path traversal (включая URL-encoded), любая ошибка резолва — 404 |
| Реклама | `src/html.ts`, `src/artifacts.ts` | Сниппет из `AD_SNIPPET_PATH` подмешивается перед последним `</body>` (или в конец документа, если тега нет); читается на каждый запрос, поэтому меняется без рестарта; пустой/отсутствующий файл — инъекции нет; `Content-Length` пересчитывается по итоговому UTF-8 буферу; `title` добавляется в `<head>`, если `<title>` в документе нет |
| Файловые операции | `src/fs-utils.ts` | Атомарная запись (tmp + `rename`), обход директории со статистикой, `null` вместо ENOENT |
| MCP | `mcp/index.ts` | stdio-адаптер на `@modelcontextprotocol/sdk`: `publish_artifact`, `list_artifacts`, `delete_artifact`; проксирует в `PUBLIC_BASE_URL/api/*` с Bearer-токеном |
| Docker | `Dockerfile`, `docker-compose.yml` | Multi-stage (deps → prod-deps → build → `node:22-alpine`), запуск от `node`, `healthcheck` на `/health`, `restart: unless-stopped`, `./data:/data`, закомментированный вариант подключения к сети NPM |
| Документация | `README.md`, `.env.example` | Этот файл + пример всех переменных окружения |

### Проверено локально

- `pnpm run build` (`tsc -p tsconfig.json`) проходит без ошибок, собираются `dist/src/*.js` и `dist/mcp/index.js`.
- `docker build -t droploom-artifact-host:latest .` собирается без ошибок (образ `285 MB`, все стадии multi-stage проходят); контейнер из него запускался: `/health` → `{"ok":true}`, `POST /api/publish` с токеном → `200` + `url`, без токена → `401`, страница отдаётся с внедрённым `<title>` и кириллицей в UTF-8, в логах Fastify слушает `0.0.0.0:3000`. Проверено локально на Docker Desktop (Windows), на Umbrel не запускалось.
- Проверка HTTP MCP-эндпоинта `.tmp/mcp-http-check.mjs`: **19/19** — `initialize` с `instructions` и `serverInfo`, JSON-ответ, `tools/list`, `publish/list/delete` через `POST /mcp`, 401 без токена и с неверным, 405 на `GET`/`DELETE`, отдача опубликованной страницы, 301 на `/:slug` не перекрыт маршрутом `/mcp`.
- Smoke-прогон `.tmp/smoke.mjs` (поднимает `dist/src/index.js` и `dist/mcp/index.js` на временной `DATA_DIR`): **54/54 проверок пройдено** — `/health`, 401 без токена и с неверным токеном, валидация slug/тела/`../`, редирект 301, UTF-8 и `Content-Length`, `Cache-Control`, отсутствие `X-Frame-Options` и `Content-Security-Policy`, вложенные файлы, 404 на отсутствующие и traversal-пути, инъекция сниппета (в том числе без `</body>` и при пустом сниппете), `ads.txt`, список и удаление артефактов, повторная публикация с заменой, HEAD, MCP initialize / tools-list / все три инструмента.

### Что осталось / чего нет

- Репозиторий не закоммичен: `git log` пуст, все файлы в статусе untracked.
- Smoke-тест лежит в `.tmp/smoke.mjs` и не подключён к `package.json`; постоянных автотестов (`pnpm test`) и CI нет.
- `docker compose up -d --build` как таковой не запускался (образ и контейнер проверены по отдельности: `docker build` + `docker run`), а стек в Portainer / Nginx Proxy Manager на Umbrel ещё не разворачивался.
- Нет линтера/форматтера (ESLint/Prettier).
- API принимает только строковые `files`: бинарные файлы (картинки и т.п.) загрузить нельзя — это соответствует ТЗ.
- Два файла `Pasted_Text_*.txt` (текст ТЗ) лежат в корне и не перечислены в `.gitignore` (`.dockerignore` их исключает).

## Быстрый старт

```bash
cp .env.example .env
# отредактируйте .env: как минимум PUBLISH_TOKEN, PUBLIC_BASE_URL и порт
mkdir -p data
sudo chown -R 1000:1000 data   # контейнер работает от пользователя node (uid 1000)
docker compose up -d --build
curl http://localhost:3000/health
```

Если `./data` создаётся впервые и принадлежит root, контейнер не сможет писать артефакты — выполните `chown` из блока выше (на Docker Desktop для Windows/macOS это не требуется).

## Переменные окружения

| Переменная | По умолчанию | Описание |
| --- | --- | --- |
| `PORT` | `3000` | Порт HTTP-сервера внутри контейнера |
| `HOST` | `0.0.0.0` | Интерфейс, на котором слушает сервер |
| `PUBLIC_BASE_URL` | `http://localhost:3000` | Публичный базовый URL, возвращается агенту после публикации |
| `PUBLISH_TOKEN` | — (обязательная) | Bearer-токен для всех `/api/*` и для MCP-адаптера |
| `DATA_DIR` | `/data/public` | Директория артефактов и `ads.txt` |
| `AD_SNIPPET_PATH` | `/data/ad-snippet.html` | Файл с рекламным HTML/JS, подмешиваемый в страницы |
| `MAX_HTML_BYTES` | `5242880` (5 МБ) | Максимальный суммарный размер артефакта |

## HTTP-эндпоинты

### Публичные (без авторизации)

| Метод | Путь | Поведение |
| --- | --- | --- |
| `GET` | `/health` | `200 { "ok": true }` |
| `GET` | `/ads.txt` | `${DATA_DIR}/ads.txt` с `Content-Type: text/plain; charset=utf-8`; если файла нет — `404` |
| `GET` | `/:slug` | `301` на `/:slug/` (query-строка сохраняется) |
| `GET` | `/:slug/`, `/:slug/*` | Файлы из `${DATA_DIR}/${slug}/`; для пустого пути и путей с `/` в конце отдаётся `index.html` |

Правила отдачи статики:

- В любой `.html`/`.htm` перед закрывающим `</body>` подмешивается содержимое `AD_SNIPPET_PATH` (если `</body>` нет — в конец документа). Сниппет читается с диска на каждый запрос, поэтому меняется без перезапуска контейнера. Пустой файл или отсутствие файла — инъекции нет. `Content-Length` считается по итоговому UTF-8 буферу.
- `Cache-Control`: HTML — `public, max-age=60`, статика — `public, max-age=86400`.
- Никаких `X-Frame-Options`, `X-XSS-Protection` и `Content-Security-Policy` сервис не добавляет.
- Защита от path traversal: `slug` проверяется по `/^[a-z0-9-]{2,64}$/`, путь файла резолвится через `path.resolve` с проверкой префикса директории, `..`, абсолютные пути и null-байты отбрасываются. Любая попытка выйти за пределы артефакта — `404`.

### Защищённые (`Authorization: Bearer <PUBLISH_TOKEN>`)

| Метод | Путь | Тело | Ответ |
| --- | --- | --- | --- |
| `POST` | `/api/publish` | `{ slug, html?, files?, title? }` | `{ ok: true, slug, url, files }` |
| `GET` | `/api/artifacts` | — | `{ ok: true, artifacts: [{ slug, url, updatedAt, sizeBytes, fileCount }] }` |
| `DELETE` | `/api/artifacts/:slug` | — | `{ ok: true, slug, deleted: true }` |
| `PUT` | `/api/ad-snippet` | `{ html }` | `{ ok: true, bytes, active }` |
| `PUT` | `/api/ads-txt` | `{ content }` | `{ ok: true, bytes }` |
| `POST` | `/mcp` | JSON-RPC 2.0 (MCP Streamable HTTP) | JSON-RPC 2.0 (ответ MCP-сервера) |

Детали `POST /api/publish`:

- `slug` — `/^[a-z0-9-]{2,64}$/`.
- `html` — полный HTML-документ; используется как `index.html`, если в `files` его нет.
- `files` — карта `{ "относительный/путь": "содержимое" }`, вложенные директории поддерживаются. После нормализации обязательно должен присутствовать `index.html` (из `files` или из `html`).
- `title` — если в `index.html` нет `<title>`, тег добавляется в `<head>` (или после `<!doctype>`, или в начало документа).
- Лимит: суммарный размер файлов и размер каждого файла ≤ `MAX_HTML_BYTES`; превышение — `413`.
- Публикация с тем же `slug` полностью заменяет старую версию артефакта (старые файлы, которых нет в новой версии, удаляются).

Ошибки возвращаются в виде `{ "ok": false, "error": "..." }` с соответствующим статусом (`400`, `401`, `404`, `413`).

### MCP по HTTP: `POST /mcp`

- Transport: MCP Streamable HTTP (`@modelcontextprotocol/sdk`), режим **stateless** — сессий и SSE-потока нет, ответ всегда `application/json`; на `GET`/`DELETE` `/mcp` отвечает `405` с заголовком `Allow: POST`.
- Авторизация: тот же `Authorization: Bearer <PUBLISH_TOKEN>`, без токена — `401`.
- Инструменты те же, что и у stdio-адаптера (`publish_artifact`, `list_artifacts`, `delete_artifact`), но вызовы идут в процесс сервера напрямую, без HTTP-круга до `/api/*`.
- Запрос должен принимать JSON: `Accept: application/json, text/event-stream`.

Пример ручной проверки:

```bash
curl -s -X POST https://tools.example.com/mcp \
  -H "Authorization: Bearer $PUBLISH_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1.0.0"}}}'
```

Подключение по URL в клиентах с поддержкой Streamable HTTP (Cursor 1.x, Claude Code и др.):

```json
{
  "mcpServers": {
    "droploom": {
      "url": "https://tools.example.com/mcp",
      "headers": { "Authorization": "Bearer тот-же-токен-что-в-.env" }
    }
  }
}
```

Если клиент умеет только stdio — либо stdio-адаптер ниже, либо мост `mcp-remote`:

```json
{
  "mcpServers": {
    "droploom": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://tools.example.com/mcp", "--header", "Authorization: Bearer тот-же-токен-что-в-.env"]
    }
  }
}
```

## Деплой в Portainer (Umbrel)

Portainer не умеет собирать образ из локальной папки, поэтому есть три пути.

### A. Собрать образ на сервере по SSH (рекомендуется для Mini-PC)

```bash
ssh umbrel@umbrel.local
# скопировать проект на сервер (git clone / scp / rsync), затем:
cd ~/droploom
docker build -t droploom-artifact-host:latest .
docker images | grep droploom   # убедиться, что образ есть на том же Docker-хосте, где живёт Portainer
```

Дальше — стек в Portainer (см. ниже). `build:` из `docker-compose.yml` в стеке нужно убрать: иначе Portainer попытается пересобрать образ из контекста, которого у него нет.

### B. Собрать на ноутбуке и импортировать в Portainer

```bash
docker build -t droploom-artifact-host:latest .
docker save droploom-artifact-host:latest | gzip > droploom-image.tar.gz
```

Затем в Portainer: **Images → Import → Upload** → выбрать `droploom-image.tar.gz`. Архитектура должна совпадать (Mini-PC на Ryzen 5 7430U и ноутбук — `linux/amd64`, так что подходит; для ARM нужен `--platform linux/amd64`).

### C. Через реестр

```bash
docker tag droploom-artifact-host:latest ghcr.io/<user>/droploom:latest
docker push ghcr.io/<user>/droploom:latest
```

В стеке Portainer тогда `image: ghcr.io/<user>/droploom:latest` (при желании — с Watchtower или пересборкой из Git-репозитория).

### Стек в Portainer (Web editor)

1. На хосте подготовить каталог с правильным владельцем (в контейнере `USER node`, uid `1000`):

```bash
sudo mkdir -p /home/umbrel/droploom/data
sudo chown -R 1000:1000 /home/umbrel/droploom/data
```

2. **Portainer → Stacks → Add stack → Web editor** и вставить:

```yaml
services:
  artifact-host:
    image: droploom-artifact-host:latest
    container_name: artifact-host
    restart: unless-stopped
    environment:
      PORT: 3000
      PUBLIC_BASE_URL: https://tools.example.com
      PUBLISH_TOKEN: ${PUBLISH_TOKEN}
      DATA_DIR: /data/public
      AD_SNIPPET_PATH: /data/ad-snippet.html
      MAX_HTML_BYTES: 5242880
    ports:
      - "3000:3000"
    volumes:
      # Только абсолютный путь: относительный ./data Portainer резолвит от своего каталога.
      - /home/umbrel/droploom/data:/data
    healthcheck:
      test:
        - CMD
        - node
        - -e
        - "fetch('http://127.0.0.1:3000/health').then((res) => process.exit(res.ok ? 0 : 1)).catch(() => process.exit(1))"
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 10s
```

3. В разделе **Environment variables** добавить `PUBLISH_TOKEN` (поле `value`) и `PUBLIC_BASE_URL` с реальным доменом, если он не вписан прямо в YAML.
4. Если `artifact-host` и Nginx Proxy Manager должны быть в одной Docker-сети, добавить в конец стека:

```yaml
networks:
  default:
    name: umbrel_main_network   # имя проверить: docker inspect <npm-контейнер> --format '{{json .NetworkSettings.Networks}}'
    external: true
```

Тогда можно убрать блок `ports` и проксировать NPM на `artifact-host:3000`. Если сеть не общая — оставьте `ports` и направьте NPM на IP хоста с портом `3000`.
5. **Deploy the stack** → статус контейнера должен стать `healthy` через ~10 секунд.

Проверка:

```bash
curl http://umbrel.local:3000/health        # {"ok":true}
docker logs artifact-host                   # Fastify: Server listening at http://0.0.0.0:3000
```

### Обновление после изменений кода

```bash
cd ~/droploom && git pull
docker build -t droploom-artifact-host:latest .
```

Затем в Portainer: **Stacks → ваш стек → Update the stack** (галочка **Re-pull image and redeploy** не нужна, если образ локальный; достаточно пересоздать контейнер). Данные в `/home/umbrel/droploom/data` и env-переменные сохраняются.

## Nginx Proxy Manager

1. **Hosts → Proxy Hosts → Add Proxy Host**.
2. **Details**:
   - Domain Names: `tools.example.com`;
   - Scheme: `http`;
   - Forward Hostname / IP: имя контейнера `artifact-host`, если NPM подключён к той же Docker-сети, иначе IP хоста с Docker (например, `192.168.1.50`);
   - Forward Port: `3000`;
   - Cache Assets: выключить (сервис сам управляет `Cache-Control`);
   - Block Common Exploits: можно включить;
   - Websockets Support: можно включить (безвредно);
   - в поле **Advanced** не добавляйте `Content-Security-Policy` и `X-Frame-Options` — они сломают рекламные скрипты.
3. **SSL**: Request a new SSL Certificate, Force SSL, HTTP/2 Support, при желании HSTS.
4. Save.

Если NPM и `artifact-host` в одной Docker-сети, проброс порта на хост не нужен: закомментируйте блок `ports` в `docker-compose.yml` и раскомментируйте секции `networks` (внешняя сеть `npm`).

Сервер запущен с `trustProxy: true`, поэтому реальный IP клиента из `X-Forwarded-For` попадает в логи.

## ads.txt и рекламный сниппет

Оба файла можно класть напрямую на хост (bind-mount `./data:/data`) или обновлять по API без перезапуска контейнера.

```bash
# ads.txt (публичный URL: https://tools.example.com/ads.txt)
mkdir -p data
printf 'google.com, pub-0000000000000000, DIRECT, f08c47fec0942fa0\n' > data/ads.txt

# ad-snippet.html — рекламный код, который попадёт в каждую HTML-страницу перед </body>
cat > data/ad-snippet.html <<'HTML'
<script async src="https://ads.example.net/snippet.js" data-client="pub-0000000000000000"></script>
HTML
```

Или через API:

```bash
curl -X PUT "$PUBLIC_BASE_URL/api/ads-txt" \
  -H "Authorization: Bearer $PUBLISH_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"content":"google.com, pub-0000000000000000, DIRECT, f08c47fec0942fa0\n"}'

curl -X PUT "$PUBLIC_BASE_URL/api/ad-snippet" \
  -H "Authorization: Bearer $PUBLISH_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"html":"<script async src=\"https://ads.example.net/snippet.js\"></script>"}'
```

Чтобы временно отключить рекламу, отправьте `{"html": ""}` — пустой сниппет не инжектится.

## Примеры curl

```bash
export PUBLIC_BASE_URL=https://tools.example.com
export PUBLISH_TOKEN=ваш-токен

# 1. Опубликовать одиночную HTML-страницу
curl -X POST "$PUBLIC_BASE_URL/api/publish" \
  -H "Authorization: Bearer $PUBLISH_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "slug": "demo-page",
    "title": "Демо-страница",
    "html": "<!doctype html><html lang=\"ru\"><head><meta charset=\"utf-8\"></head><body><h1>Привет!</h1></body></html>"
  }'

# 2. Опубликовать проект из нескольких файлов
curl -X POST "$PUBLIC_BASE_URL/api/publish" \
  -H "Authorization: Bearer $PUBLISH_TOKEN" \
  -H "Content-Type: application/json" \
  -d @- <<'JSON'
{
  "slug": "demo-app",
  "files": {
    "index.html": "<!doctype html><html><body><link rel=\"stylesheet\" href=\"styles/main.css\"><script src=\"app.js\"></script></body></html>",
    "app.js": "console.log('hello from artifact');",
    "styles/main.css": "body { font-family: system-ui; }"
  }
}
JSON

# 3. Список опубликованного
curl -H "Authorization: Bearer $PUBLISH_TOKEN" "$PUBLIC_BASE_URL/api/artifacts" | jq

# 4. Удалить артефакт
curl -X DELETE -H "Authorization: Bearer $PUBLISH_TOKEN" "$PUBLIC_BASE_URL/api/artifacts/demo-page"

# 5. Проверить отдачу (без авторизации)
curl -i "$PUBLIC_BASE_URL/demo-app/"
```

Ответ на публикацию:

```json
{
  "ok": true,
  "slug": "demo-page",
  "url": "https://tools.example.com/demo-page/",
  "files": ["index.html"]
}
```

## MCP-адаптер (stdio)

`mcp/index.ts` — компактный stdio-сервер, который проксирует вызовы в `PUBLIC_BASE_URL/api/*` с `PUBLISH_TOKEN`. Регистрация инструментов и `instructions` общие с `/mcp` (`src/mcp-tools.ts`). Инструменты:

- `publish_artifact(slug, html?, files?, title?)`
- `list_artifacts()`
- `delete_artifact(slug)`

### Описание для агента (instructions)

Сервер отдаёт это описание в ответе на `initialize` (поле `instructions`), так что агент получает контекст без дополнительной настройки клиента:

```text
droploom публикует статические HTML-артефакты и отдаёт их по публичному URL.

Когда какой инструмент вызывать:
- пользователь просит опубликовать страницу, отчёт, дашборд или лендинг по ссылке — publish_artifact; в ответе верни пользователю поле url;
- нужно понять, что уже опубликовано, или найти slug — list_artifacts;
- нужно снять публикацию — delete_artifact.

Правила:
- slug — только строчные латинские буквы, цифры и дефис, 2–64 символа (например, "sales-report-2026"); повторная публикация с тем же slug полностью заменяет предыдущую версию;
- передавай либо html целиком (одиночная страница), либо files — карту относительных путей { "index.html": "...", "app.js": "...", "styles/main.css": "..." }, где index.html обязателен;
- внешние ресурсы (CDN-скрипты, шрифты, картинки по URL) работают: жёсткого CSP и sandbox-iframe нет; рекламный сниппет сервер подмешивает сам перед </body>, вставлять его в html не нужно;
- лимит — MAX_HTML_BYTES (по умолчанию 5 МБ) на артефакт; файлы только текстовые (html, css, js, json, svg, txt);
- опубликованная страница доступна без авторизации по полю url из ответа.
```

### Что видит агент в `tools/list`

| Инструмент | title | Описание | Аннотации |
| --- | --- | --- | --- |
| `publish_artifact` | Publish HTML artifact | Публикует или обновляет статический HTML-артефакт на droploom и возвращает публичный URL. Передайте либо `html` целиком, либо `files` (карта относительных путей, обязателен `index.html`). | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: true` |
| `list_artifacts` | List artifacts | Возвращает опубликованные артефакты: slug, публичный URL, дату изменения, размер и число файлов. | `readOnlyHint: true` |
| `delete_artifact` | Delete artifact | Удаляет опубликованный артефакт по slug. | `destructiveHint: true` |

`serverInfo`: `{ "name": "droploom", "version": "1.0.0" }`. Параметры схемы: `slug` — regex `/^[a-z0-9-]{2,64}$/`, `html` и `files` — опциональные строки/карта строк, `title` — опциональная строка (вставляется в `index.html`, если в нём нет `<title>`).

Перед запуском адаптера соберите проект: `pnpm install && pnpm build` (в Docker-образе `dist/mcp/index.js` уже готов).

### Конфиг для Cursor (`.cursor/mcp.json` или `~/.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "droploom": {
      "command": "node",
      "args": ["/opt/droploom/dist/mcp/index.js"],
      "env": {
        "PUBLIC_BASE_URL": "https://tools.example.com",
        "PUBLISH_TOKEN": "тот-же-токен-что-в-.env"
      }
    }
  }
}
```

### Конфиг для Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "droploom": {
      "command": "node",
      "args": ["/opt/droploom/dist/mcp/index.js"],
      "env": {
        "PUBLIC_BASE_URL": "https://tools.example.com",
        "PUBLISH_TOKEN": "тот-же-токен-что-в-.env"
      }
    }
  }
}
```

### Вариант без локального Node — через уже запущенный контейнер

```json
{
  "mcpServers": {
    "droploom": {
      "command": "docker",
      "args": [
        "compose",
        "-f", "/opt/droploom/docker-compose.yml",
        "exec", "-T",
        "-e", "PUBLIC_BASE_URL=https://tools.example.com",
        "-e", "PUBLISH_TOKEN=тот-же-токен-что-в-.env",
        "artifact-host", "node", "dist/mcp/index.js"
      ]
    }
  }
}
```

На Windows путь к Node берите из fnm (`%APPDATA%\fnm\node-versions\v24.20.0\installation\node.exe`) или используйте вариант через Docker.

## Разработка

```bash
pnpm install
pnpm build       # tsc -> dist/src/*.js, dist/mcp/index.js
pnpm typecheck
```

Локальный запуск без Docker (Linux/macOS):

```bash
PUBLISH_TOKEN=dev-token \
PUBLIC_BASE_URL=http://localhost:3000 \
DATA_DIR="$PWD/data/public" \
AD_SNIPPET_PATH="$PWD/data/ad-snippet.html" \
pnpm start

# в другом терминале — MCP-адаптер
PUBLIC_BASE_URL=http://localhost:3000 PUBLISH_TOKEN=dev-token pnpm mcp
```

PowerShell:

```powershell
$env:PUBLISH_TOKEN="dev-token"; $env:DATA_DIR="$PWD\data\public"; $env:AD_SNIPPET_PATH="$PWD\data\ad-snippet.html"; pnpm start
```

## Структура проекта

```
.
├── Dockerfile             # multi-stage: deps -> prod-deps -> build -> node:22-alpine runtime, USER node
├── docker-compose.yml     # сервис artifact-host, порт 3000, ./data:/data, healthcheck
├── .env.example
├── package.json
├── tsconfig.json
├── mcp/
│   └── index.ts           # stdio MCP-адаптер: проксирует вызовы в PUBLIC_BASE_URL/api/*
└── src/
    ├── index.ts           # точка входа: конфиг, listen, graceful shutdown
    ├── server.ts          # Fastify: публичные маршруты, /api/*, /mcp, авторизация, ошибки
    ├── api.ts             # схемы запросов и операции /api/* (общие для HTTP и MCP)
    ├── mcp-http.ts        # MCP поверх Streamable HTTP: POST /mcp (stateless)
    ├── mcp-tools.ts       # instructions + регистрация publish_artifact / list_artifacts / delete_artifact
    ├── config.ts          # переменные окружения + валидация zod
    ├── artifacts.ts       # публикация/список/удаление, ads.txt, ad-snippet
    ├── static.ts          # MIME-типы, Cache-Control, резолв файлов артефакта
    ├── html.ts            # инъекция рекламного сниппета и <title>
    ├── fs-utils.ts        # атомарная запись, чтение, статистика директорий
    └── errors.ts          # AppError с HTTP-статусом
```

## Безопасность

- Сервис не изолирует артефакты друг от друга: они отдаются с того же origin, что и сайт. Публикуйте только собственный или доверенный контент — HTML-артефакт может читать cookies и `localStorage` домена `tools.example.com`.
- `PUBLISH_TOKEN` обязателен, сравнение выполняется за постоянное время (SHA-256 + `timingSafeEqual`).
- Отдаваемые файлы нельзя выйти за пределы `${DATA_DIR}/<slug>/`: путь нормализуется и проверяется по префиксу директории.

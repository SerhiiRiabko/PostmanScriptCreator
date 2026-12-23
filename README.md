# PostmanScriptCreator

AI-генератор тест-скриптів для Postman: URL або cURL + опис → `pm.test(...)`-скрипт, колекції, імпорт і експорт Postman JSON.

Адреса: http://95.111.240.154/postman/ (потрібен вхід).

## Server / Infrastructure

- **Hosting:** Contabo Cloud VPS (migrated from Hetzner on 2026-09-01)
- **IP:** 95.111.240.154
- **OS:** Ubuntu 24.04
- **Folder:** `/home/deploy/apps/PostmanScriptCreator`
- **Process manager:** pm2, процес `postman-script-creator` (`pm2 list`, `pm2 logs postman-script-creator`)
- **Reverse proxy:** nginx, `location /postman/` → `http://localhost:3001/` (префікс відрізається)
- **Git remote:** SSH — `git@github.com:SerhiiRiabko/<repo>.git`, authenticated via deploy key `~/.ssh/id_ed25519` on the server (no tokens in the remote URL)

## Вхід і користувачі

Реєстрації немає: логіни створюються лише з консолі сервера.

```bash
cd /home/deploy/apps/PostmanScriptCreator
node scripts/user.js add <login>      # створити (пароль від 10 символів, вводиться приховано)
node scripts/user.js passwd <login>   # змінити пароль (усі сесії цього логіна завершаться)
node scripts/user.js del <login>      # видалити
node scripts/user.js list
```

Колекції спільні для всіх користувачів.

## Безпека

| Що | Як |
|---|---|
| Паролі | scrypt із випадковою сіллю на кожного, порівняння за сталий час; файл `data/users.json` (права 600, не в git) |
| Сесія | cookie `psc_session`, підписана HMAC-SHA256 (`SESSION_SECRET`), `HttpOnly`, `SameSite=Strict`, живе `SESSION_TTL_HOURS` (12 год). Зміна пароля чи видалення користувача анулює його сесії |
| Підбір пароля | 10 невдалих спроб за 15 хв з одного IP або на один логін → 429. Невідомий логін перевіряється так само довго, як відомий (не видно, які логіни існують) |
| XSS / HTML-ін'єкції | CSP `script-src 'self'`: жодного вбудованого JS чи `onclick` у сторінках, усе в `app.js`/`login.js`. Усі дані з сервера екрануються перед вставкою в HTML |
| CSRF | `SameSite=Strict` + перевірка `Origin`/`Referer` на всіх POST/PATCH/DELETE |
| Ін'єкції у вхідні дані | кожне поле перевіряється на тип і довжину; id у шляхах — лише UUID; імпорт Postman JSON обмежено (5 МБ, глибина 30, до 2000 запитів); SQL у проєкті немає |
| Витрати на AI | `/api/generate` — до 15 запитів на хвилину на користувача |
| Мережа | застосунок слухає лише `127.0.0.1:3001`, назовні — тільки через nginx |
| Ключі | ключ Gemini передається в заголовку, а не в URL (не потрапляє в логи) |
| Помилки | клієнт отримує коротке повідомлення без стеку й внутрішніх деталей |

⚠️ Сайт поки працює по HTTP на IP, тож пароль іде мережею відкритим текстом. Коли буде домен із HTTPS — поставити `COOKIE_SECURE=true` і `COOKIE_PATH=/` (якщо сайт буде в корені домену).

## Налаштування (`.env`)

Див. `.env.example`. Обов'язкові: `GROQ_API_KEY` або `GEMINI_API_KEY`, `SESSION_SECRET` (від 32 символів — без нього застосунок не стартує).

## Деплой

```bash
cd /home/deploy/apps/PostmanScriptCreator
git pull
# лише перший раз: дописати в .env SESSION_SECRET, HOST, COOKIE_PATH і створити логін
pm2 restart postman-script-creator --update-env
```

# HANDOFF — thunderbird-conversations (форк delaemdelo)

> Апстрим: `thunderbird-conversations/thunderbird-conversations` (remote `origin`).
> Ветка `main` = `cf37c618`.

## Что это
Аддон «Thunderbird Conversations» — глиттер-вид переписки (тема с цепочками
писем) для Mozilla Thunderbird. TypeScript + WebExtension API, сборка через
собственный скрипт `scripts/build.sh` (без webpack/vite — просто сборка
аддона в каталог dist + zip).

## Сборка (проверено, успешна)
```bash
npm install        # ~10 сек; npm warn install-scripts — не критично
npm run build      # = ./scripts/build.sh
npm run prod       # прод-сборка (--prod)
```
Результат: каталог `dist/` (распакованный аддон: _locales, options, ...) —
именно его устанавливают в Thunderbird; zip-архив аддона в процессе лога.

## Прочие команды
- `npm run dev` — dev-HTML + watch (для отладки UI вне Thunderbird)
- `npm test` — lint (eslint) + typescript + prettier + node-тесты

## Особенности
- Чистый JS/TS-проект: не нужны Rust/Go/нативные зависимости — собирается
  где угодно, где есть Node (проверено на Node 26).
- `npm install` ругается на install-scripts (новая политика npm 12) —
  предупреждение, не ошибка.
- Артефакты (dist/, node_modules) в git не входят; `git clean -fdX` возвращает
  к чистому клону, пересборка ~15 сек.

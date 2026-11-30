# Meridian Learning Center — GitHub Pages

Это статический сайт: после сборки GitHub Pages отдаёт только HTML, CSS,
JavaScript и файл модели `building.glb`. Серверный код не используется.

## Первая публикация

1. Открой в репозитории **Settings → Pages**.
2. В блоке **Build and deployment → Source** выбери **GitHub Actions** и нажми
   **Save**. Не выбирай **Deploy from a branch**: в этом режиме GitHub отдаёт
   исходную папку проекта и не создаёт файл `dist/models/building.glb`.
3. Отправь коммит в `main`. Workflow `Deploy static site to GitHub Pages`
   выполнит `npm ci`, `npm run build` и опубликует `dist/`.

После успешного workflow сайт будет доступен по адресу:
`https://varyzgin.github.io/hospital/`.

## Важный файл модели

Модель обязана быть в репозитории по пути
`public/models/building.glb`. Проверить это перед отправкой можно так:

```bash
git ls-files public/models/building.glb
```

Команда должна вывести этот путь. Если она ничего не вывела:

```bash
git add public/models/building.glb
git commit -m "Add building model"
git push
```

Workflow включает GitHub Pages автоматически, если она ещё не активирована,
и публикует только собранную папку `dist/`.

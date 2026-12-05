---
title: omphalos.mount
sidebar:
  label: mount
  badge:
    variant: note
    text: Server
---

```js
function omphalos.mount(router)
```

[[macro api/serverOnly]]


Mount an [express router][1] created by [[omphalos.createRouter()]] into the
underlying application so that it can respond to requests from panels and
graphics.

All mounted routers automatically mount under a path that makes then unique to
your bundle, `/bundles/<bundle-name>`; thus, any routes exposed by the router
have this prefix automatically.

From a panel or a graphic the route is normally fetched with
[[omphalos.fetch()]], which adds the bundle portion of the URL for you:

```js title="Fetch a mounted route"
  const data = await omphalos.fetch('/help/commands').then(response => response.json());
```

Custom routers are mounted in the order that extensions are loaded, and calling
`omphalos.mount()` more than once adds more routers rather than replacing the
earlier ones.

Example:

```js title="Simple Router Test"
  const router = omphalos.createRouter();

  router.get('/my_custom_route', (req, res) => res.send('it worked!'))
  omphalos.mount(router);
```

 [1]: http://expressjs.com/en/api.html#express.router

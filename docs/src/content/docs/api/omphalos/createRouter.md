---
title: omphalos.createRouter
sidebar:
  label: createRouter
  badge:
    variant: note
    text: Server
---

```js
function omphalos.createRouter()
```

[[macro api/serverOnly]]

Create and return back a new [express router][1] to allow your extension to
respond to any requests it may need to respond to, expose the routes of used
libraries, etc.

The created router can be mounted using [[omphalos.mount()]], which makes its
routes available below `/bundles/<bundle-name>`. From a panel or a graphic they
can then be requested with [[omphalos.fetch()]], which fills in the bundle
portion of the URL automatically.

```js title="Simple router Test"
  const router = omphalos.createRouter();

  router.get('/my_custom_route', (req, res) => res.send('it worked!'))
  omphalos.mount(router);
```

 [1]: http://expressjs.com/en/api.html#express.router
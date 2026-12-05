---
title: omphalos.fetch
sidebar:
  label: fetch
  badge:
    variant: note
    text: Client
---

```js
function omphalos.fetch(path)
function omphalos.fetch(path, options)
function omphalos.fetch(path, bundleName)
function omphalos.fetch(path, bundleName, options)
```

[[macro api/clientOnly]]

Fetch a URL from the web routes of a bundle. This is a thin wrapper around the
browser [fetch API][1] which automatically prefixes the path with the base URL
of the bundle (`/bundles/<bundle-name>`), so code in a panel or a graphic does
not need to know which bundle it is running as a part of.

The path is always relative to the base of the bundle. A route added to a
router created by [[omphalos.createRouter()]] and mounted with
[[omphalos.mount()]] as `/custom/route` in a bundle named `my-bundle` is
available at `/bundles/my-bundle/custom/route`, and is fetched like this:

```js title="Fetch a route in the current bundle"
  const response = await omphalos.fetch('/custom/route');
  const data = await response.json();
```

By default the fetch targets the bundle that the calling asset belongs to; to
reach a route in a different bundle, pass the bundle name as the second
argument:

```js title="Fetch a route from another bundle"
  const response = await omphalos.fetch('/custom/route', 'other-bundle');
```

An options object, if given, is passed to fetch unchanged, so this supports
everything that fetch does:

```js title="Fetch with options"
  const response = await omphalos.fetch('/custom/route', {
    method: 'POST',
    body: JSON.stringify({ command: 'click' }),
    headers: { 'Content-Type': 'application/json' }
  });
```

The return value is the Response object from the underlying fetch; it is not
read or transformed in any way.

Paths that are already fully qualified are used as they are, without adding a
bundle prefix; this includes absolute URL's (`https://example.com/thing`) and
paths that already start with `/bundles/`.

 [1]: https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API

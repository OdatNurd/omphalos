---
title: omphalos.bundleUrl
sidebar:
  label: bundleUrl
  badge:
    variant: note
    text: Client
---

```js
function omphalos.bundleUrl(path)
function omphalos.bundleUrl(path, bundleName)
```

[[macro api/clientOnly]]

Resolve a path into the URL of a route in a bundle; this is the same resolution
that [[omphalos.fetch()]] performs, and is exposed for cases where a URL is
needed instead of a request.

This is useful for the `src` of an image, the `href` of a link, or anything
else that takes a URL rather than a fetch call:

```js title="Build a URL to a bundle route"
  const url = omphalos.bundleUrl('/images/logo.png');
  // => '/bundles/my-bundle/images/logo.png'
```

The path is relative to the base of the bundle, which defaults to the bundle
that the calling asset belongs to; pass a bundle name to target a different
bundle.

Paths that are already fully qualified are returned unchanged, which includes
absolute URL's (`https://example.com/thing`) and paths that already start with
`/bundles/`.

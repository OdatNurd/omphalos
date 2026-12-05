import { config } from '#core/config';
import { logger } from '#core/logger';

import { SYSTEM_BUNDLE,
         MSG_STORAGE_UPDATE, MSG_GLOBAL_STORAGE_UPDATE,  MSG_TRIGGER_SOUND,
         EVENT_PEER_CONNECTED, EVENT_PEER_DISCONNECTED,
         getAudioTypeInfo
       } from '@odatnurd/omphalos-common/constants';

import { assert } from '#api/assert';

import { setValue, getValue, deleteValue } from '#core/storage';

import { listenFor } from '#core/network';

import { discoverBundles, getBundleLoadOrder } from '#core/bundle_resolver';
import { resolve } from 'path';

import { sendStaticTemplate, sendStaticFile } from '#core/static';

import express from 'express';
import jetpack from 'fs-jetpack';


// =============================================================================


/* Get our subsystem logger. */
const log = logger('loader');


/* Exceptions of this class represent errors in loading bundles that are related
 * to files being missing; this does not include any exceptions that might be
 * thrown during the execution of extension code at startup. */
export class BundleLoadError extends Error {
  constructor(message = "", ...args) {
    super(message, ...args);
  }
}


// =============================================================================


/* This is the error template function for when a panel or a graphic is missing;
 * unlike the main template, this does not try to initialize the API since there
 * is nothing in the page to access it anyway. */
function assetError(manifest, file, assetType) {
  const prefix = resolve(manifest.omphalos.location, '..');
  const shortName = file.substring(prefix.length + 1);

  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>${assetType} missing</title>
      <link rel="stylesheet" type="text/css" href="/defaults/css/${assetType}s.css" >
    </head>
    <body>
      Unable to locate ${assetType} file: <strong>${shortName}</strong>
    </body>
    </html>
  `
}


// =============================================================================


/* This is the page template function for panels and graphics; this injects the
 * code needed to allow the asset to connect to the back end and initialize its
 * API. */
function assetTemplate(dom, manifest, asset, assetType) {
  // A flag to control whether or not we attempt to automatically inject
  // Alpine.js and its plugins.
  //
  // This is here so that in the future when we extend this to allow the bundle
  // manifest to know this asset wants to be using things or not (or be auto),
  // we are ready to go.
  const autoDetectAlpine = true;

  // Tracks whether or not Alpine is needed, and the plugins we want.
  let needsAlpine = false;
  const requiredPlugins = new Set();

  // Are we trying to auto-detect Alpine and plugins?
  //
  // Specificaly saying yes to Alpine always injects it. Giving a list of Alpine
  // plugins always includes those. When Alpine is turned off for an asset, this
  // never runs. Otherwise, this runs to auto detect.
  //
  // This gives the bundle author the ability to either free-ball it, or specify
  // specifically that they want it.
  if (autoDetectAlpine === true) {
    // A mapping between attributes that we look for, and the name of a plugin
    // file that we want to load.
    const alpinePluginsMap = {
      'x-anchor': 'anchor',
      'x-collapse': 'collapse',
      'x-intersect': 'intersect',
      'x-mask': 'mask',
      'x-sort': 'sort'
    };

    // Using TreeWalker, we want to traverse the parsed DOM to look for nodes
    // that have plugin attributes we care about.
    //
    // The argument here uses NodeFilter.SHOW_ELEMENT to ensure that we skip
    // over the text/comment nodes, except that linkedom doesn't support that,
    // so we just inline the value.
    const walker = dom.window.document.createTreeWalker(
      dom.window.document.documentElement,
      1 // dom.window.NodeFilter.SHOW_ELEMENT
    );

    let currentNode = walker.currentNode;
    while (currentNode !== null) {
      if (currentNode.attributes.length > 0) {
        // Iterate over all of the attributes of this node.
        for (const attr of Array.from(currentNode.attributes)) {
          const name = attr.name;

          // These attributes track that a DOM element is supposed to be an
          // Alpine component; this indicates we need Alpine.
          if (name === 'x-data' || name === 'data-x-data') {
            needsAlpine = true;
            continue;
          }

          // Scan for plugins by checking to see if there is an attribute that
          // matches or starts with the attribute for this element.
          //
          // When we find one, we know that we need that particular plugin; this
          // is also an implicit need for Alpine.
          for (const [prefix, plugin] of Object.entries(alpinePluginsMap)) {
            if (name === prefix || name.startsWith(`${prefix}.`) === true || name.startsWith(`${prefix}:`) === true) {
              requiredPlugins.add(plugin);
              needsAlpine = true;
            }
          }
        }
      }
      currentNode = walker.nextNode();
    }
  }

  // Build the entire injection string in memory first to avoid triggering
  // multiple DOM parses when assigning to innerHTML.
  let injectionHtml = `
    <link rel="stylesheet" type="text/css" href="/defaults/css/${assetType}s.css" >
    <script src="/socket.io/socket.io.js"></script>
    <script src="/omphalos-api.js"></script>
    <script>
      omphalos.__init_api(${JSON.stringify(manifest)}, ${JSON.stringify({ ...asset, type: assetType })}, ${config.toString()})
    </script>
  `;

  // If we need Alpine, then we need to inject Alpine and any other supporting
  // code for it.
  if (needsAlpine === true) {
    // Generate tags for the list of required plugins; these need to be added
    // before Alpine. This can be an empty list.
    let pluginScripts = '';
    for (const plugin of requiredPlugins) {
      pluginScripts += `<script defer src="/alpine/plugins/${plugin}.js"></script>\n      `;
    }

    // We want the style that we need for Alpine, then the plugin scripts,
    // and then the Alpine script itself.
    injectionHtml += `
      <style>[x-cloak] { display: none !important; }</style>
      ${pluginScripts}<script defer src="/alpine/alpine.js"></script>
    `;
  }

  // Create a temporary element and put our HTML into it, so that it gets
  // parsed.
  const content = dom.window.document.createElement('content');
  content.innerHTML = injectionHtml;

  // Add the children of the element that we created to the start of the head
  // element in the page when we serve it.
  dom.window.document.querySelector('head').prepend(...content.children);
}


// =============================================================================


/* This function sets up all of the routes needed to serve:
 *   - all panel files
 *   - all graphic files
 *   - the loose assets from both panels and graphics
 *
 * In particular, we serve the panel and graphic files with specific routes so
 * that we can modify the content of the file on the fly as we send it to the
 * browser, and the remainder of the assets are served as static files.
 *
 * The function needs to be given the package.json manifest of the bundle, the
 * key that represents what assets are being exposed ('panels' or 'graphics'),
 * the path for those assets, and a potential router object to add the routes
 * to.
 *
 * If the given router is null then this will create a new one to use, allowing
 * the call point to only get new routers when needed.
 *
 * The return value is a potential router; this will be null if there was no
 * router given and none is needed, a new router if we were given null and we
 * needed a router, or the router passed in if it existed. */
function setupAssetRoutes(manifest, bundleName, assetType, router) {
  // Create maps betweem the known asset types and the keys and paths associated
  // with them from the manifest.
  const assetTypes = {
    panel: {
      key: 'panels',
      path: manifest.omphalos.panelPath,
      useTemplate: true
    },
    graphic: {
      key: 'graphics',
      path: manifest.omphalos.graphicPath,
      useTemplate: true
    },
    sound: {
      key: 'sounds',
      path: manifest.omphalos.soundPath,
      useTemplate: false
    },
  }

  // Look up the appropriate paths based on the asset type. This must be an
  // asset type that we know about, or we will bomb (this is a programmer error,
  // not a user error).
  const assetInfo = assetTypes[assetType];
  if (assetInfo === undefined) {
    throw new BundleLoadError(`${assetType} is invalid for bundle ${bundleName}`);
  }

  // Alias the keys in the asset info for brevity.
  const assetKey  = assetTypes[assetType].key;
  const assetPath = assetTypes[assetType].path;

  // Alias the full path to the assets we're serving.
  const fullAssetPath = resolve(manifest.omphalos.location, assetPath);

  log.info(`setting up routes for '${bundleName}' ${assetKey}`);

  // If the manifest doesn't have any entries for the asset key that we are
  // trying to serve, then we don't need to do anything else.
  const assets = manifest.omphalos[assetKey];
  if (assets === undefined || assets.length === 0) {
    log.warn(`bundle '${bundleName}' has no ${assetKey}; skipping setup`);
    return router;
  }

  // All of the assets of this type are going to be served out of a specific
  // folder in the package, which needs to exist and be a folder or we can't
  // serve anything.
  //
  // Unlike missing assets, this is a deal breaker on loading. We allow for
  // missing files but not a broken folder.
  if (jetpack.exists(fullAssetPath) !== 'dir') {
    log.error(`bundle '${bundleName}' has a ${assetKey} path that does not exist: ${assetPath}`);
    throw new BundleLoadError(`${assetKey} path is missing for bundle ${bundleName} (${assetPath})`);
  }

  // All of the URL's that we are going to add to the router are based on this
  const baseUrl = `/bundles/${bundleName}/${assetKey}`;

  // If we were not given a router, then create one now.
  router ??= express.Router({ caseSensitive: true });

  // Add in a route for each of the specifically designated assets.
  for (const asset of assets) {
    // Get the full path to the static file that we want to serve and the URL
    // that it will be known by internally
    const staticFile = resolve(fullAssetPath, asset.file);
    const staticUrl = `${baseUrl}/${asset.file}`

    // Verify that the static file that we're going to serve actually exists;
    // We still set up a route for it, or when it appears there at runtime it
    // will get sent as a regular asset and not get properly "massaged".
    log.debug(`${staticUrl} maps to ${assetPath}/${asset.file}`);
    if (jetpack.exists(staticFile) !== 'file') {
      log.error(`file does not exist: ${staticFile}`)
    }

    // Attempt to loosely validate that sound files provided are of a type that
    // modern browsers actually support natively.
    if (assetType === 'sound') {
      if (getAudioTypeInfo(asset.file).valid === false) {
        log.warn(`sound file '${asset.file}' has an extension that may not be playable in browsers`);
      }
    }

    // If the static file is not rooted in the asset path, then a relative path
    // is trying to escape; log an error and don't add a static route.
    //
    // Note: this file could still be served if its relative path ends it inside
    // the panel or graphic folders, since those are served wholesale.
    if (staticFile.startsWith(fullAssetPath) === false) {
      log.error(`file is not contained within the appropriate asset path`);
      continue;
    }

    // Files that are supposed to use page templates need to have a special
    // route handler so that their content can be modified to inject the API and
    // default style information that we provide.
    if (assetInfo.useTemplate === true) {
      // Set up template handlers for expanding out the page.
      const error = () => assetError(manifest, staticFile, assetType);
      const templ = (dom) => assetTemplate(dom, manifest, asset, assetType);

      // Add in a route for it to serve this specific static file.
      router.get(staticUrl, (req, res) => sendStaticTemplate(req, res, staticFile, error, templ));
    } else {
      // Add a route to the static file directly
      router.get(staticUrl, (req, res) => sendStaticFile(req, res, staticFile))
    }
  }

  // Now that we're done with the individual files, set up a route to serve the
  // rest of the content of the panels in this bundle.
  log.debug(`serving static content: ${baseUrl} -> ${assetPath}`);
  router.use(baseUrl, express.static(fullAssetPath));

  return router;
}


// =============================================================================


/* Check the bundle manfest given to see if it contains any extension code or
 * not. If it does, then the file will be loaded, its internal extension point
 * will be gathered, and then executed.
 *
 * If any error occurs while loading the bundle, an exception will be thrown to
 * signal that error condition; otherwise we return normally.
 *
 * It is not considered an error for there to be no extension.
 *
 * The return value is an object that represents the list of symbols that the
 * imported module exported for other bundles to use. This could be an empty
 * object. */
async function loadBundleExtension(omphalos, manifest, bundleName, bundles) {
  log.info(`loading code extensions for '${bundleName}'`);

  // If the manifest doesn't include an extension endpoint, then there is
  // nothing for us to do, so we can leave.
  const extensionFile = manifest.omphalos.extension;
  if (extensionFile === undefined) {
    log.warn(`bundle '${bundleName}' has no extensions; skipping setup`);
    return {};
  }

  // Grab a symbol out of a module; looks first in the top level, and if the
  // symbol is not there, grabs it from the default if possible. Will return
  // undefined if the symbol does not appear in either location or if there
  // is no default export list at all when trying to look in it.
  const getSymbol = (mod, sym) => mod[sym] ? mod[sym] :
                                 (mod.default ? mod.default[sym] : undefined);

  // Get the path to the full extension file entry point.
  const fullExtensionFile = resolve(manifest.omphalos.location, extensionFile);

  log.debug(`${extensionFile} maps to ${fullExtensionFile}`);
  if (jetpack.exists(fullExtensionFile) !== 'file') {
    log.error(`file does not exist: ${fullExtensionFile}`)
    throw new BundleLoadError(`unable to find extension file ${extensionFile}`)
  }

  // Import the module from the bundle location; the extension file needs to
  // be made explicitly relative to bundle.
  const extension = await import(fullExtensionFile);
  const entryPoint = getSymbol(extension, 'main');

  if (entryPoint === undefined) {
    throw new BundleLoadError(`the extension endoint does not export the symbol 'main'`);
  }

  /* A mapping of raw system constants to the camelCase function names exposed
   * on the server-side omphalos.event API object. */
  const serverEvents = {
    peerConnected: EVENT_PEER_CONNECTED,
    peerDisconnected: EVENT_PEER_DISCONNECTED,
  };

  // Set up a bundle specific version of the API; this is the global API but
  // with some fields swapped out for bundle specific items.
  const bundle_api = {
    ...omphalos,

    log: logger(bundleName),
    bundle: structuredClone(manifest),

    // Mount a router scoped to this bundle's base URL; the prefix is not
    // something the extension code supplies or can override, which is why the
    // bundle side of the API only takes the router itself.
    mount: router => {
      assert(router !== undefined, 'no router provided to mount');
      omphalos.mount(`/bundles/${bundleName}`, router);
    },

    // The event bus for this specific extension instance.
    event: {
      ...omphalos.event,

      // The exposed listenFor needs to do error checking and infer missing
      // bundles; the call into the network code assumes that this has been done
      // and just implements it.
      on: (eventName, bundleTarget, listener) => {
        assert(eventName !== undefined, 'message not specified');
        assert(bundleTarget !== undefined || listener !== undefined, 'no event listener callback supplied');

        // Second argument is optional but listener is required; if the call signature
        // has only two arguments, infer the bundle and use it as the listener.
        if (listener === undefined) {
          listener = bundleTarget;
          bundleTarget = bundleName;
        }

        return listenFor(eventName, bundleTarget, listener);
      },

      // Directs a message to all listeners in the current bundle;
      raise: (eventName, data) => omphalos.event.raiseToBundle(eventName, bundleName, data)
    },

    // Bundle persistent storage accessors.
    storage: {
      // Store the value of the given key into the permanent storage of this
      // bundle. This sends a message to other bundle members to tell them that
      // the value changed, and sends a refresh to the system dashboard so that
      // it can update its inspector.
      set: (key, value) => {
        const oldValue = getValue(bundleName, key);
        setValue(bundleName, key, value);
        bundle_api.event.raiseToBundle(MSG_STORAGE_UPDATE, bundleName,
                                       { key, value, oldValue });
        // This is the actual system bundle and not the sentinel we use for our
        // routing; the messagte has to be sent to this bundle or the panel in
        // the dashboard won't see it.
        bundle_api.event.raiseToBundle(MSG_GLOBAL_STORAGE_UPDATE, SYSTEM_BUNDLE,
          { bundle: bundleName, key, value }
        )
      },

      // Retrive the value of a specific bundle's key/valye pair, which may
      // return the entire object if no key is provided, and provide a default
      // value for a key that does not exist.
      get: (key, defaultValue) => getValue(bundleName, key, defaultValue),

      // Delete the value of a key from the permanent storage. Then tell all
      // members of the bundle that the variable is gone, and also update the
      // global inspector panel.
      delete: (key) => {
        const oldValue = getValue(bundleName, key);
        deleteValue(bundleName, key);
        bundle_api.event.raiseToBundle(MSG_STORAGE_UPDATE, bundleName,
                                       { key, value: undefined, oldValue });
        // This is the actual system bundle and not the sentinel we use for our
        // routing; the messagte has to be sent to this bundle or the panel in
        // the dashboard won't see it.
        bundle_api.event.raiseToBundle(MSG_GLOBAL_STORAGE_UPDATE, SYSTEM_BUNDLE,
          { bundle: bundleName, key }
        )
      },

      // Attach a listener to a specific key that executes a callback when the
      // value changes. Because the server taps into the same EventBridge loop
      // as the network logic, we just intercept the storage update event
      // directly here.
      on: (key, callback) => {
        assert(key !== undefined, 'a key name must be provided');
        assert(typeof callback === 'function', 'callback must be a function');

        return bundle_api.event.on(MSG_STORAGE_UPDATE, (data) => {
          if (data.key === key) {
            callback(data.value, data.oldValue, key);
          }
        });
      }
    },

    // The Skepsis factory wrapper for server-side code execution; this has the
    // same interface as that which is used for the client side API, except that
    // here we don't need to lazy load because we have access to the actual
    // storage.
    Skepsis: (key, defaultValue) => {
      assert(key !== undefined, 'Skepsis requires a key');

      if (bundle_api.storage.get(key) === undefined && defaultValue !== undefined) {
        bundle_api.storage.set(key, defaultValue);
      }

      return {
        get value() {
          return bundle_api.storage.get(key);
        },

        set value(newValue) {
          bundle_api.storage.set(key, newValue);
        },

        on: (callback) => {
          return bundle_api.storage.on(key, callback);
        },

        update: () => {
          const current = bundle_api.storage.get(key);
          if (typeof current === 'object' && current !== null) {
            bundle_api.storage.set(key, current);
          }
        }
      }
    },

    sound: {
      play: (soundName, arg2, arg3) => {
        let targetBundle = bundleName;
        let options = {};

        if (typeof arg2 === 'string') {
          targetBundle = arg2;
          options = arg3 || {};
        } else if (typeof arg2 === 'object') {
          options = arg2;
        }

        bundle_api.event.raiseToBundle(MSG_TRIGGER_SOUND, SYSTEM_BUNDLE, {
          bundle: targetBundle,
          sound: soundName,
          options: options
        });
      },

      get: (soundName, targetBundleName) => {
        const target = targetBundleName || bundleName;
        const targetManifest = bundles[target];

        assert(targetManifest !== undefined, `bundle '${target}' not found.`);

        const soundDef = (targetManifest.omphalos.sounds || []).find(s => s.name === soundName);
        assert(soundDef !== undefined, `sound '${soundName}' not found in bundle '${target}'.`);

        const overrides = getValue(target, `__sys_audio:${target}:${soundName}`, {});
        return {
          volume: overrides.volume ?? soundDef.volume,
          pan: overrides.pan ?? soundDef.pan
        };
      },

      set: (soundName, arg2, arg3) => {
        let targetBundle = bundleName;
        let options = {};

        if (typeof arg2 === 'string') {
          targetBundle = arg2;
          options = arg3 || {};
        } else if (typeof arg2 === 'object') {
          options = arg2;
        }

        const targetManifest = bundles[targetBundle];
        assert(targetManifest !== undefined, `bundle '${targetBundle}' not found.`);

        const soundDef = (targetManifest.omphalos.sounds || []).find(s => s.name === soundName);
        assert(soundDef !== undefined, `sound '${soundName}' not found in bundle '${targetBundle}'.`);

        const key = `__sys_audio:${targetBundle}:${soundName}`;
        const existing = getValue(targetBundle, key, {});
        const newValue = { ...existing, ...options };

        // Commit directly to the target bundle's storage dictionary
        setValue(targetBundle, key, newValue);

        // Announce to the target bundle so its assets update immediately
        bundle_api.event.raiseToBundle(MSG_STORAGE_UPDATE, targetBundle, {
          key,
          value: newValue,
          oldValue: existing
        });

        // Announce to the system bundle so the dashboard inspectors refresh
        bundle_api.event.raiseToBundle(MSG_GLOBAL_STORAGE_UPDATE, SYSTEM_BUNDLE, {
          bundle: targetBundle,
          key,
          value: newValue
        });
      }
    }
  }

  // Dynamically generate the system event wrapper functions based on our list
  // of server events.
  for (const [fnName, rawEvent] of Object.entries(serverEvents)) {
    const wrapper = (bundleTarget, listener) => bundle_api.event.on(rawEvent, bundleTarget, listener);

    // Our wrapper has a property for the content of the event string, so that
    // you can raise the event manually if needed, based on the handler.
    wrapper.eventName = rawEvent;
    bundle_api.event[fnName] = wrapper;
  }

  // Invoke the entrypoint to initialize the module
  await entryPoint(bundle_api);

  // Return the list of symbols that this module has declared for export
  return getSymbol(extension, 'symbols') ?? {};
}


// =============================================================================


/* Given a bundle manifest, attempt to load the content. This includes loading
 * the extension module (if any) and invoking the entry point as well as
 * returning a router that will serve the panels and overlays for the bundle
 * as appropriate.
 *
 * The loader expects to get an object with the symbols that were exported from
 * other bundles that loaded before this one. This is keyed on the bundle name,
 * and will have empty objects for bundles that loaded but had no symbols.
 *
 * If the bundle has any panels or graphics that it needs to serve, the manifest
 * will be given a "router" key that gives a router object that knows how to
 * handle the appropriate routes.
 *
 * If there is any error in loading the bundle, such as a missing resource or
 * an error occurs while launching the extension code, this will raise an
 * exception. */
async function loadBundle(omphalos, manifest, bundles) {
  let router = null;

  // Alias the name of the bundle for simplicity.
  const bundleName = manifest.omphalos.name;
  log.info(`loading bundle ${bundleName} v${manifest.version}`);

  // console.dir(manifest, { depth: null });

  // TODO: Do we want to allow graphics and panels to serve from the same place?
  //       If so, we need to take special care, like making only one router for
  //       both paths, and so on.
  //
  // TODO: Should we use only a single router for all bundles instead of 1 per?
  //       We could refactor so that this call gets a router argument insted of
  //       having a local, and alter the call point, and then there would be a
  //       single router for all bundles core files. Is this a speed or space
  //       enhancement of any kind?

  // If this bundle has an extension, then load it now. If there is an extension
  // but there is some issue with it, this will raise an exception, which will
  // be caught by the loader.
  //
  // The return value (assuming no exception) is an object which contains the
  // symbols this bundle exported, which might be empty/
  const symbols = await loadBundleExtension(omphalos, manifest, bundleName, bundles);

  // Set up the asset routes as needed. These don't signal an error back because
  // it's not as catastrophic if an assetis missing; this could be done on
  // purpose as development of the bundle progresses.
  router = setupAssetRoutes(manifest, bundleName, 'panel', router);
  router = setupAssetRoutes(manifest, bundleName, 'graphic', router);
  router = setupAssetRoutes(manifest, bundleName, 'sound', router);

  // Return the router and exported symbols back to the caller; may be null.
  return { router, symbols };
}


// =============================================================================


/* This function does all of the work of bundle loading. In particular it will
 * discover all of the bundles that exist in the configured locations, validate
 * that they have a proper package file, that they are compatible with the
 * current version of the application, and ensure that their dependent
 * packages exist as well.
 *
 * Once that is done, each bundle is loaded in appropriate order to ensure that
 * dependencies are satisfied. If a bundle fails to load, its dependents will
 * also not be loaded.
 *
 * The return value is an object that keys all of the loaded bundles with their
 * manifest information, an array of router objects that route traffic for
 * bundles, and the complete list of exported symbols. */
export async function loadBundles(omphalos, appManifest) {
  // Discover all bundles that we can load and return a DAG that represents the
  // dependency structure between the bundles.
  const bundles = discoverBundles(appManifest);

  // Now that we have a list of bundles that we know all have satisfied, non
  // cyclic dependencies, determine the load order.
  const loadOrder = getBundleLoadOrder(bundles);

  // Loop over the load order and load each bundle in turn. As each bundle is
  // loaded, we add it's manifest to this loaded bundle list; this allows us to
  // elide any bundles whose dependents did not load. We also store any routers
  // we get for later return.
  const loadedBundles = {};
  const routers = [];
  for (const name of loadOrder) {
    try {
      // Check the list of dependencies against the list of loaded bundles; if
      // any are missing, we can't load this bundle.
      const deps = Object.keys(bundles[name].omphalos.deps);
      deps.forEach(depName => {
        if (loadedBundles[depName] === undefined) {
          throw new BundleLoadError(`cannot load ${name}; dependency ${depName} did not load`)
        }
      });

      // Load the bundle; this will throw an exception if there are any issues.
      // If any routes need to be served, the manifest we pass in will be given
      // a "router" key that includes an appropriate router.
      const { router, symbols } = await loadBundle(omphalos, bundles[name], bundles);
      if (router !== null) {
        routers.push(router);
      }

      // Add this bundle as one that loaded.
      loadedBundles[name] = bundles[name];
      omphalos.exportSymbols[name] = symbols;
    }
    catch (errorObj) {
      log.error(`error while loading ${name}: ${errorObj}`);
      if (errorObj instanceof BundleLoadError === false) {
        log.error(errorObj.stack);
      }
    }
  }

  // Return the array of routers that we created (if any) and the list of
  // loaded bundle manifests.
  return { routers, bundles: loadedBundles };
}


// =============================================================================

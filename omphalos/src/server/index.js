import { config } from '#core/config';
import { logger } from '#core/logger';

import * as sys_constants from '@odatnurd/omphalos-common/constants';

import { assert } from '#api/assert';

import { loadBundles } from '#core/bundle_loader';
import { setupSocketIO, dispatchMessageEvent } from '#core/network';
import { loadStorage, getValue } from '#core/storage';
import { loadTokens, requireAuth } from '#core/tokens';
import { getRESTRouter } from '#core/rest';

import { sendStaticTemplate } from '#core/static';

import { Server } from 'socket.io';

import { resolve } from 'path';

import jetpack from 'fs-jetpack'
import semver from 'semver';

import express from 'express';
import compression from 'compression';
import http from 'http';


// =============================================================================


/* Get our subsystem logger. */
const log = logger('core');


// =============================================================================


/* This is the error template for when we try to server up a SPA route from the
 * main index.html file and it's not present.
 *
 * This should never happen unless someone has done something silly externally
 * because this file is part of the installation of the application. */
function spaErrorPage() {
  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Well that is embarassing</title>
    </head>
    <body>
      Unable to locate the main application file; did something go wrong during
      application install? Please check the Omphalos logs for more detailed
      errors.
    </body>
    </html>
  `
}


// =============================================================================


/* This marks up the static HTML file that we serve so that it will initialize
 * the omphalos API object for use in the top level page.
 *
 * This presupposes that the static file already has all of the required
 * resources in the required location, and all we need to do is inject the
 * script call that will initialize the API. */
function spaTemplate(dom, bundles, version) {
  // Create a small stub manifest to pass in for API initialization; the only
  // part of this that is needed by the top level code is a faked up bundle
  // name that identifies us as the system bundle.
  const manifest = {
    name: sys_constants.SYSTEM_DASHBOARD,
    version,
    "omphalos": {
      "name": sys_constants.SYSTEM_DASHBOARD,
      "compatibleRange": `~${version}`,
      "panelPath": sys_constants.DEFAULT_PANEL_PATH,
      "graphicPath": sys_constants.DEFAULT_GRAPHIC_PATH,
      "soundPath": sys_constants.DEFAULT_SOUND_PATH,
      "deps": bundles
    }
  };

  // Create a fake asset entry; as above the only part of this that is needed is
  // an asset name, which is purely informational and allows us to distinguish
  // logs in the browser console.
  const asset = {
    name: "system-dashboard",
    type: "system"
  }

  // Append the app version into the document title.
  dom.window.document.title += ` (v${manifest.version})`;

  const content = dom.window.document.createElement('content');
  content.innerHTML = `
    <script>
      omphalos.__init_api(${JSON.stringify(manifest)}, ${JSON.stringify(asset)}, ${config.toString()})
    </script>
  `;

  // Add the content children at the end of the head element.
  dom.window.document.querySelector('head').append(...content.children);
}


// =============================================================================


/* Construct a server side omphalos API object, which is passed to the lifecycle
 * main entry point of all bundles to give them access to the application.
 *
 * This fills out most of the API structure; some items are per bundle and
 * require a bundle to load, so they are stubbed out here as placeholders before
 * return as a reminder of the contract. */
function makeTemplateAPIObject(app, io) {
  const exportSymbols = {};

  const eventObj = {
    // The specific broadcast functions are wired up here using the top level IO
    raiseToBundle: (eventName, targetBundle, data) => {
      assert(targetBundle !== undefined, 'valid bundle not specified');
      assert(eventName !== undefined, 'message not specified');

      io.to(targetBundle).emit('message', { bundle: targetBundle, event: eventName, data });
      dispatchMessageEvent(targetBundle, eventName, data);
    },

    // General raise and on listeners require the target bundle context, and
    // will thus be fully fleshed out by the bundle loader.
    on: undefined,
    raise: undefined
  };

  return {
    __sys_constants: sys_constants,

    // The list of symbols that are exported by bundles; the keys are the names
    // of bundles and the objects are the symbols from that object.
    exportSymbols,

    // The global socket.io context.
    socketIO: io,

    // Create and return a brand new router to allow the extension code to
    // expose its own web routes.
    createRouter: options => express.Router(options),

    // Mount a router created by createRouter() into the application.
    //
    // This is the internal form of the call; the bundle loader replaces this
    // with a version that always hands us the bundle's own prefix as the path,
    // so extension code only ever calls mount(router) and never gets to decide
    // where its routes live.
    //
    // The path argument here exists purely so that the loader has something to
    // pass the prefix through.
    mount: (path, router) => {
      assert(router !== undefined, 'no router provided to mount');
      app.use(path, router);
    },

    // Build a import function that looks up symbols from the list of exported
    // symbols from other bundles that loaded before us.
    import: modName => {
      assert(modName !== undefined, 'module name not specified');
      return exportSymbols[modName] ?? {}
    },

    // The logger is specific to the extension since it has the bundle name  in
    // it, so it gets set up when a bundle loads.
    log: undefined,

    // The bundle configuration is specific to the bundle and is inserted when
    // a bundle is loaded.
    bundle: undefined,

    // Application configuration
    config: config.getProperties(),

    // The event bus for this specific extension instance.
    event: eventObj,

    // Manipulating bundle specific persistent storage requires that we know the
    // current bundle, which is not known until the bundle actually loads.
    storage: {
      set: undefined,
      get: undefined,
      delete: undefined,
      on: undefined,
    },

    // Skepsis variable container
    Skepsis: undefined,

    // Trigger a toast message.
    toast: (msg, level, timeout_secs) => {
      const levels = ['message', 'info', 'warning', 'success', 'error'];

      level ||= 'message';

      assert(msg !== undefined, 'no toast message text given');
      assert(levels.indexOf(level) !== -1, `unknown toast level '${level}'`);

      // Direct the message to the front end; we don't need to use the full
      // sender here since nothing on the server side can do anything about a
      // toast anyway.
      io.to(sys_constants.SYSTEM_DASHBOARD).emit('message', {
        bundle: sys_constants.SYSTEM_DASHBOARD,
        event: 'toast', data:
        { toast: msg, level, timeout: timeout_secs * 1000 }
      });
    }
  }
}


// =============================================================================


/* Try to load an existing token from the database, and if we find one, use it
 * to set up the database. */
async function launchServer() {
  const manifest = jetpack.read(resolve(config.get('baseDir'), 'package.json'), 'json');

  const startMsg = `${manifest.name} version ${manifest.version} launching`;
  const sep = '-'.repeat(startMsg.length);

  log.info(sep);
  log.info(startMsg);
  log.info(sep);

  // Get the expected node engine from the package manifest; this could end up
  // being undefined if there is not one.
  //
  // If there is not a declared version, the someone is pulling some
  // shennanigans because we put one in there specifically to gate things.
  const manifestVersion = manifest?.engines?.node;
  if (manifestVersion === undefined) {
    log.warn('CAUTION: The engines.node field has been removed from the package manifest');
    log.warn("CAUTION: use the 'allowOutdatedEngine' setting if you need to disable the engine check");
  } else {
    const currentNode = process.versions.node;

    // If the version in the manifest is not satisfied, then either display a
    // warning and continue, or blow up, depending on the setting used.
    if (semver.satisfies(currentNode, manifestVersion) === false) {
      log.warn(`${manifest.name} requires node ${manifestVersion}, but current version is ${currentNode}`);
      if (config.get('allowOutdatedEngine') === true) {
        log.warn(`CAUTION: 'allowOutdatedEngine' is enabled; allowing boot anyway`);
      }
      else {
        log.error(`refusing to launch due to incorrect/outdated node version`);
        return;
      }
    }
  }

  // The express application that houses the routes that we use to carry out
  // authentication with Twitch as well as serve user requests.
  const app = express();
  app.use(express.json());
  app.use(compression());

  // Create a server to serve our content
  const server = http.createServer(app);

  // The configuration tells us which, if any, extra hosts should be allowed to
  // make requests.
  const corsOrigin = config.get('cors.origin').map(entry => {
    if (entry.startsWith('/') && entry.endsWith('/')) {
      return new RegExp(entry.substring(1, entry.length - 1));
    }

    return entry;
  });

  if (corsOrigin.length !== 0) {
    log.info(`CORS origin: ${corsOrigin}`);
  } else {
    log.info('no extra CORS origin added')
  }

  // Create a socket-io server using the eiows server as the back end, wrapped
  // inside of our main server.
  const io = new Server(server, {
    cors: {
      origin: corsOrigin,
    }
  });

  // Initialize the storage systems; these will load any files that may already
  // exist and get them ready.
  loadStorage();
  loadTokens();

  // Get the template API object that we will pass to extension code; it will
  // get filled out by the module loader.
  const omphalos = makeTemplateAPIObject(app, io);

  // Discover and load all bundles; we get a list of routers that serve files
  // for any that have any; apply them all.
  const { bundles, routers } = await loadBundles(omphalos, manifest);
  routers.forEach(router => app.use(router));

  // Initialize all of the websocket related code now that bundles are loaded.
  setupSocketIO(io, bundles);

  // Inject the list of bundles into requests; this has to happen before we
  // set up the file routes, since they rely on this information.
  app.use((req, res, next) => {
    req.bundles = bundles;
    next()
  });

  // Create and mount the router for our REST API.
  const apiRouter = getRESTRouter(io);
  app.use('/api', apiRouter);

  // The list of top level pages is a known quanity; if there is a request for
  // one of them, serve the main page instead of an error page.
  const spaFile = resolve(config.get('baseDir'), 'www', 'index.html')
  const templ = dom => spaTemplate(dom, bundles, manifest.version);

  // The bare top URL is the dashboard; serve the SPA directly.
  app.get("/", (req, res) => {
    log.debug('request for site root; serving SPA directly');
    sendStaticTemplate(req, res, spaFile, spaErrorPage, templ);
  });

  // Set up some middleware that will serve static files out of the static
  // folder so that we don't have to inline the pages in code. This must be
  // registered AFTER the SPA route handlers to prevent the raw file from being
  // served.
  app.use(express.static('www'));

  // Our last route is a wildcard. Since the client now uses a hash-based
  // router, we need to redirect any unmatched server paths to their hash
  // equivalents. This ensures both valid legacy links (like /mixer) route
  // correctly, and invalid links correctly trigger the SPA's 404 component.
  app.get('/*', (req, res) => {
    res.redirect(`/#${req.originalUrl}`);
  });

  // Get the server to listen for incoming requests.
  const webPort = config.get('port');
  await server.listen(webPort, () => {
    log.info(`listening for requests at http://localhost:${webPort}`);
  });
}


// =============================================================================


try {
  // Boom goes the proverbial dynamite.
  await launchServer();
}
catch (err) {
  log.error('===============================================================');
  log.error(`FATAL STARTUP ERROR: ${err.message}`);
  log.error('===============================================================');
  if (err.stack !== undefined) {
    log.error(err.stack);
  }

  // Flag the OS that the application failed, but allow the event loop to drain
  // naturally so async file streams (like Winston) can flush.
  process.exitCode = 1;
}


// =============================================================================

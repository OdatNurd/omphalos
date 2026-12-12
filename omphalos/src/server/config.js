import 'dotenv/config';

import convict from 'convict';
import json5 from 'json5';
import jetpack from 'fs-jetpack';

import { existsSync, mkdirSync, accessSync, copyFileSync, constants } from 'fs';
import { homedir } from 'os';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

/* These special constants are used as the name of the configuration folder and
 * the name of the configuration file within that folder, respectively. They're
 * used to set up the configuration variables. */
const APP_NAME = 'omphalos';
const CONFIG_FILE = 'omphalos.json';
const CONFIG_FILE_TEMPLATE = 'omphalos.json.example';

/* The files that store persistent information for the storage system; these are
 * stored in the configuration folder. */
const STORAGE_FILE = 'storage.json';
const TOKENS_FILE = 'tokens.json';

/* __dirname is not available in this module type, but we can create our own
 * value with the same name based on the URL of the current file. */
const __dirname = dirname(fileURLToPath(import.meta.url));


// Tell convict about json5 so that our configuration file can have comments in
// it without the parser taking a dump on our heads.
convict.addParser([
  { extension: 'json', parse: json5.parse }
]);


// =============================================================================


/* This sets the configuration schema to be used for the overlay. */
export const config = convict({
  // When the config system is started this value is populated with the
  // current base directory of the project install location.
  baseDir: {
    doc: 'The directory that represents the root of the project; set at runtime',
    format: '*',
    default: ''
  },

  // When the config system is started this value is populated with the location
  // of the configuration folder, whose location is distinct based on the OS
  // in use.
  configDir: {
    doc: 'The OS specific configuration folder; set at runtime',
    format: '*',
    default: ''
  },

  // When the config system is started this value is populated with the location
  // from which to load bundles; this is usually a location inside of the
  // configuration folder.
  bundleDir: {
    doc: 'the folder that contains installed bundles; set at runtime',
    format: '*',
    default: ''
  },

  // The location that bundles stored as omphalos-bundle files are extracted to
  // when the system starts. This path is automatically scanned for bundles
  // after the extraction pass, so that we can seamlessly load compressed
  // bundles without any extra logic.
  bundleCacheDir: {
    doc: 'the folder that omphalos-bundle files are extracted to; set at runtime',
    format: '*',
    default: ''
  },

  // The location from which overrides to bundles that are installed as
  // omphalos-bundle files are sourced.
  //
  // All such bundle files, whether they are actively extracted this session or
  // not, cause a scan in this folder for a folder named after the bundle. If
  // one exists, the files here are recursively copied over top of the extracted
  // files.
  overrideDir: {
    doc: 'the folder that contains bundle override files; set at runtime',
    format: '*',
    default: ''
  },

  // The core system and bundles can both persist data into a key-value storage
  // mechanism; this stores the name of the file used for that.
  storageFile: {
    doc: 'The full path to the file that is used for persistent object storage',
    format: '*',
    default: ''
  },

  // The core system persists access tokens into this file.
  tokensFile: {
    doc: 'The full path to the file that is used for API token storage',
    format: '*',
    default: ''
  },

  // By default, Omphalos will refuse to run if the node version being used is
  // older than its manifest version specifies. Turning this value on will allow
  // the start to continue; a warning is generated in this case.
  allowOutdatedEngine: {
    doc: 'Allow Omphalos to start even if the version of node does not match the package manifest',
    format: Boolean,
    env: 'ALLOW_OUTDATED_ENGINE',
    default: false
  },

  // When in developer mode, extra controls and logs are present which are not
  // normally available. This is useful during development and possibly also for
  // more advanced users.
  developerMode: {
    doc: 'Controls developer mode, which enables extra logging and controls',
    format: Boolean,
    env: 'DEVELOPER_MODE',
    default: false
  },

  // The port that the internal web server listens for connections on.
  port: {
    doc: 'The port that the server should listen on',
    format: 'port',
    env: 'PORT',
    default: 3000
  },

  cors: {
    origin: {
      doc: 'The list of CORS hosts to allow as a request origin',
      format: Array,
      env: 'CORS_ORIGIN',
      default: []
    }
  },

  // Options taht control our logging output; these allow you to specify the
  // levels of logs that are sent out, wether the logs get sent to the console,
  // to a file, or both, and what the timestamps look like.
  logging: {
    level: {
      doc: 'Sets the logging level that rhe server uses',
      format: ['error', 'warn', 'info', 'debug', 'silly'],
      default: 'info',
      env: 'LOG_LEVEL'
    },
    console: {
      doc: 'Controls wether logs go to the console or not',
      format: Boolean,
      default: true,
      env: 'LOG_TO_CONSOLE'
    },
    file: {
      doc: 'The name of the log file to generate on disk; empty for no log',
      format: '*',
      default: '',
      env: 'LOG_FILENAME'
    },
    timestamp: {
      doc: 'The format string for the timestamps that get written as part of the log',
      format: '*',
      default: 'YYYY-MM-DD HH:mm:ss.SSS',
      env: 'LOG_TIMESTAMP'
    }
  },

  // When loading bundles, these values allow for the specification of other
  // bundles to load other than the ones in the configuration area's bundle
  // folder, and a list of bundles to not load even if found.
  bundles: {
    // This list names bundles that should be exempt from the runtime load check
    // to verify that the verison of Node being used to run Omphalos satisfies
    // the bundle engine requirement. Such bundles will load anyway, but with a
    // warning banner.
    ignoreNodeEngines: {
      doc: 'Bundles whose node engine requirements should be ignored at startup',
      format: Array,
      default: [],
      env: 'IGNORE_NODE_ENGINES'
    },
    additional: {
      doc: 'A list of paths to bundles to load that are outside of the bundle directory',
      format: Array,
      default: [],
      env: 'ADDITIONAL_BUNDLES'
    },
    ignore: {
      doc: 'A list of bundles which should not be considered for loading even if found',
      format: Array,
      default: [],
      env: 'IGNORE_BUNDLES'
    }
  }
});


// =============================================================================


/* Bootstraps out the configuration folder in the user's configuration location
 * (the location of which is platform specific), and ensures that all files that
 * should be there when it is created are there. An example of this is the
 * configuration file sample.
 *
 * This will automatically upgrade the bootstrap files inside the folder when the
 * application version changes. */
function boostrapConfigFolder(baseDir, configPath) {
  const sourcePath = resolve(baseDir, 'bootstrap', APP_NAME);
  const versionFile = resolve(configPath, '.bootstrap_version');

  // We need the current app version to know if we should run the bootstrap.
  const appManifest = jetpack.read(resolve(baseDir, 'package.json'), 'json');

  // If the config folder exists, check to see if it has already been
  // bootstrapped for the current version of the application or not.

  // If it has, then we can leave. WHen the file is missing or the version
  // mismatches (including if the current version is older), we fall through to
  // let the bootstrap happen. This way on downgrade the example configs revert
  // back, but any folders that are no longer needed are left alone (which is
  // the good upgrade path).
  if (existsSync(configPath) === true) {
    const lastVersion = jetpack.read(versionFile);
    if (lastVersion === appManifest.version) {
      return;
    }
  }

  // Create the config folder with the permissions that we want, and then
  // bootstrap the files over. We need to create the folder ourselves or Jetpack
  // won't give it the appropriate permissions.
  //
  // Should the folder already exist, this will have no effect.
  jetpack.dir(configPath, { mode: 0o700 });

  // Bootstrap the files over. Jetpack natively merges directories, and the
  // overwrite flag will safely clobber the READMEs and .example files with the
  // latest versions. The user should not be touching those.
  jetpack.copy(sourcePath, configPath, { overwrite: true });

  // Stamp the configuration folder with the current version so we don't waste
  // time doing this again until the next upgrade.
  jetpack.write(versionFile, appManifest.version);
}


// =============================================================================


/* Based on the current operating system, look up the appropriate folder to
 * store application specific configuration and files in and return the name of
 * it. In addition, if the folder does not already exist, it will be created.
 *
 * This uses best practices (as far as a simple Google points out anyway) for
 * the location to use based on the operating system in use. */
function getOSConfigDir(baseDir) {
  let root;

  // Start by getting the root path, which is OS specific.
  switch (process.platform) {
    // Linux should be in .config in the home folder, unless XDG says that the
    // user thinks it should be stored elsewhere instead.
    case "linux":
      root = `${process.env.XDG_CONFIG_HOME || `${homedir()}/.config`}`;
      break;

    // On Windows, the configuration is always in AppData, which presumably is
    // something that always exists because the OS puts it there.
    case "windows":
      root = `${process.env.APPDATA}`;
      break;

    // On MacOS, the location is hard coded and always the same right up until
    // Apple decides to change it without warning because why not, right?
    case "darwin":
      root = `${homedir()}/Library/Application Support`
      break;

    default: throw new Error(`Unknown process platform ${process.platform}`);
  }

  // Add in the application specific portion, and ensure that the folder exists.
  return resolve(root, APP_NAME);
}


// =============================================================================


/* Calculate what the base of the project folder is; this is required for some
 * aspects that need to grab files relative to the root. */
const baseDir = resolve(__dirname, '../..');
const configDir = getOSConfigDir(baseDir);
const configFile = resolve(configDir, CONFIG_FILE);

/* Ensure that the configuration folder exists; this will create and populate it
 * with samples if it doesn't. */
boostrapConfigFolder(baseDir, configDir);

/* Store our base paths into the configuration object. */
config.set('baseDir', baseDir);
config.set('configDir', configDir)
config.set('bundleDir', resolve(configDir, 'bundles'));
config.set('bundleCacheDir', resolve(configDir, '.cache'));
config.set('overrideDir', resolve(configDir, 'overrides'));
config.set('storageFile', resolve(configDir, STORAGE_FILE));
config.set('tokensFile', resolve(configDir, TOKENS_FILE));

/* If the configuration file exists, load it. */
if (existsSync(configFile) === true) {
  config.loadFile(configFile);
}

/* Validate that everything in the configuration file is valid. */
config.validate();
// console.log(`configuration is: \n${config.toString()}`);


// =============================================================================

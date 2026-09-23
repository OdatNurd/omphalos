import jetpack from 'fs-jetpack';
import { resolve, dirname, relative } from 'path';
import { fileURLToPath } from 'url';


// =============================================================================


// Determine our current location so we know where to base things from.
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Determine the project root based on the location of this script, and then
// get the path to the static folder and the node_modules folders within the
// root.
const projectRoot = resolve(__dirname, '..');
const staticDir = resolve(projectRoot, 'static');
const modulesDir = resolve(projectRoot, 'node_modules');


// =============================================================================


// The list of copy rules that we have for copying items. This will copy either
// single files or folders, clobbering over anything that might exist there
// already.
const copyTasks = [
  // GridStack
  {
    src: 'gridstack/dist/gridstack-all.js',
    dest: 'gridstack/gridstack-all.js'
  },
  {
    src: 'gridstack/dist/gridstack.min.css',
    dest: 'gridstack/gridstack.min.css'
  },

  // Tabler Icons (Outline Only)
  {
    src: '@tabler/icons-webfont/dist/tabler-icons.min.css',
    dest: 'tabler/tabler-icons.min.css'
  },
  {
    src: '@tabler/icons-webfont/dist/fonts/tabler-icons.woff2',
    dest: 'tabler/fonts/tabler-icons.woff2'
  },

  // Alpine.js (Core)
  {
    src: 'alpinejs/dist/cdn.min.js',
    dest: 'alpine/alpine.js'
  },

  // Alpine.js (Official Plugins)
  {
    src: '@alpinejs/anchor/dist/cdn.min.js',
    dest: 'alpine/plugins/anchor.js'
  },
  {
    src: '@alpinejs/collapse/dist/cdn.min.js',
    dest: 'alpine/plugins/collapse.js'
  },
  {
    src: '@alpinejs/intersect/dist/cdn.min.js',
    dest: 'alpine/plugins/intersect.js'
  },
  {
    src: '@alpinejs/mask/dist/cdn.min.js',
    dest: 'alpine/plugins/mask.js'
  },
  {
    src: '@alpinejs/sort/dist/cdn.min.js',
    dest: 'alpine/plugins/sort.js'
  }
];


// =============================================================================


console.log('Copying static dependencies from node_modules...');

for (const task of copyTasks) {
  // Get the paths relative to their destinations.
  const src = resolve(modulesDir, task.src);
  const dest = resolve(staticDir, task.dest);

  // Relative versions of the above, in case we need to display any messaging.
  const relativeSrc = relative(projectRoot, src);
  const relativeDest = relative(projectRoot, dest);

  // If the source is a directory, remove the destination completely before
  // copying. This ensures no orphaned files (like removed font formats) clutter
  // up the static folder when versions change.
  const srcType = jetpack.exists(src);
  if (srcType !== false) {
    if (srcType === 'dir' && jetpack.exists(dest) !== false) {
      jetpack.remove(dest);
    }

    jetpack.copy(src, dest, { overwrite: true });
    console.log(`[OK] Copied -> ${relativeDest}`);
  } else {
    console.warn(`[WARN] Source missing, skipping -> ${relativeSrc}`);
  }
}

console.log('Dependency update complete.');


// =============================================================================

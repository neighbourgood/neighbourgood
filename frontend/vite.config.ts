import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
	plugins: [
		sveltekit({
			adapter: adapter(),
			// Kit 3 dropped the built-in $lib alias; keep it so imports stay unchanged.
			alias: { $lib: 'src/lib' },
			// Disable SvelteKit's built-in CSRF origin check ('*' trusts every origin,
			// the 3.x spelling of the former `checkOrigin: false`).
			// This app authenticates via JWT in the Authorization header, not cookies,
			// so cross-site form submissions cannot carry valid credentials.
			// The check incorrectly blocks multipart/form-data uploads when browsers
			// omit the Origin header for same-origin fetches in production.
			csrf: {
				trustedOrigins: ['*']
			}
		})
	],
	server: {
		proxy: {
			'/api': {
				target: 'http://localhost:8300',
				changeOrigin: true,
				rewrite: (path) => path.replace(/^\/api/, '')
			}
		}
	}
});

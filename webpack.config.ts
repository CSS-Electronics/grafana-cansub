import CopyWebpackPlugin from 'copy-webpack-plugin';
import path from 'path';
import webpack, { type Configuration } from 'webpack';
import { merge } from 'webpack-merge';
import grafanaConfig, { type Env } from './.config/webpack/webpack.config';

const config = async (env: Env): Promise<Configuration> => {
  const baseConfig = await grafanaConfig(env);

  return merge(baseConfig, {
    plugins: [
      // The plugin is built as an AMD module, so webpack wraps every chunk (including the
      // Web Worker) in define(); workers have no AMD loader, so give them a no-op one.
      new webpack.BannerPlugin({
        banner: 'if(typeof define==="undefined"){self.define=function(d,f){(typeof d==="function"?d:f)()}}',
        raw: true,
      }),
      // Licences of the bundled packages (the CANsub SDK licence requires its notice in every copy).
      new CopyWebpackPlugin({ patterns: [{ from: '../THIRD_PARTY_NOTICES.md', to: '.' }] }),
    ],
    resolve: {
      alias: {
        // One @preact/signals-core instance for the plugin and the @csselectronics packages:
        // separate copies would have separate signal registries.
        '@preact/signals-core': path.resolve(process.cwd(), 'node_modules', '@preact', 'signals-core'),
      },
    },
  });
};

export default config;

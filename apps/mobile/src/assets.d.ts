// The bundler turns an imported image into an image source (T-1939). The app's tsconfig loads no Expo types, so this says it.
declare module '*.png' {
  import type { ImageSourcePropType } from 'react-native';
  const source: ImageSourcePropType;
  export default source;
}

// The app's entry. The polyfills come first, so every module of the app finds them; no extension, so Metro picks the native file on a phone.
import './src/polyfills';
import 'expo-router/entry';

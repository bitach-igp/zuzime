// A font file imported by `fonts.ts`: the bundler gives its address.
declare module '*.ttf' {
  const file: string | { uri: string };
  export default file;
}

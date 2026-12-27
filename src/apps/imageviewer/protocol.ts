// Image Viewer wire protocol. The viewer renders SVG *text* files: the VFS is
// text-oriented, so an "image" here is a file whose contents are an SVG
// document. The worker reads the file and hands the glue a data URL; anything
// that is not SVG comes back as an error.

/** Input pushed from the glue to the worker on the 'ui' topic. */
export type ViewerInput = { kind: 'open'; path: string };

/** Render payload posted from the worker to the glue. */
export type ViewerRender =
  | { kind: 'show'; path: string; dataUrl: string }
  | { kind: 'error'; message: string };
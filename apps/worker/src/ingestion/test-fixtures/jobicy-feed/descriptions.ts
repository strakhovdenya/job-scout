export const twoParagraphs = 'Build & review café.\n\nShip reliable tools.';

export const inertHtml = [
  '<p data-test="hidden-attribute">Build &amp; review caf&eacute;.</p>',
  '<script>hidden-script</script>',
  '<style>hidden-style</style>',
  '<template><p>hidden-template</p></template>',
  '<iframe src="https://resource.example/">hidden-frame</iframe>',
  '<img src="https://resource.example/" alt="hidden-image">',
  '<p>Ship reliable\u001B[31m tools.</p>',
].join('');

export const unreadableHtml =
  '<p>&nbsp;</p><template>hidden-template</template>';
export const exactDescription = 'é'.repeat(32_768);
export const oversizedDescription = `${exactDescription}x`;

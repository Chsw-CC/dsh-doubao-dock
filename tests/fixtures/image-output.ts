// Final answer shape captured from a real work-chat image generation on
// 2026-12-06. IDs and signed image URLs are replaced with offline fixtures.
export const richMediaImageBlock = {
  block_type: 10084, block_id: 'image-layout', parent_id: 'image-meta',
  content: { rich_media_layout_block: {
    media: [{ type: 6, creation: {
      type: 1, id: 'image-task', image: {
        key: 'generated-image-key',
        image_thumb: { url: 'https://fixture.invalid/thumb.png', width: 384, height: 384 },
        image_ori: { url: 'https://fixture.invalid/original.png', width: 1536, height: 1536 },
        image_preview: { url: 'https://fixture.invalid/preview.png', width: 1536, height: 1536 },
        image_ori_raw: { url: 'https://fixture.invalid/original-raw.png', width: 1536, height: 1536 },
        status: 2, tips: '',
      }, style_config: { aspect_ratio_style: '1' },
    } }], style_config: { enable_creation_layout_fallback: '1' },
  } }, is_finish: true, control_info: { collapse_block_id: 'elapsed' }, patch_type: 2,
}

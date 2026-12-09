import { MAX_IMAGE_FILE_BYTES } from '@magpdf/protocol';
import { format, t } from '../i18n';

export const IMAGE_FILE_ACCEPT = 'image/png,image/jpeg,.png,.jpg,.jpeg';

export function imageFileData(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    if (file.size > MAX_IMAGE_FILE_BYTES) {
      reject(
        new Error(format(t.components.imageTooLarge, { n: MAX_IMAGE_FILE_BYTES / (1024 * 1024) })),
      );
      return;
    }
    const reader = new FileReader();
    const failed = () => reject(new Error(t.components.imageReadFailed));
    reader.onerror = failed;
    reader.onabort = failed;
    reader.onload = () => {
      const data = reader.result;
      const comma = typeof data === 'string' ? data.indexOf(',') : -1;
      if (typeof data === 'string' && comma >= 0) resolve(data.slice(comma + 1));
      else failed();
    };
    reader.readAsDataURL(file);
  });
}

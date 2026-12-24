import type { AppSettings, SettingsHost } from '@magpdf/editor';

/**
 * 画第一帧之前把偏好设置读一遍：界面灰度（方案 8.3）一上来就对，不会先按默认画一下再换。读得慢（超过
 * `limitMs`）或者读不出来时照默认画；外壳挂上以后自己还会再读一次。
 */
export async function preloadSettings(
  host: SettingsHost | undefined,
  apply: (settings: AppSettings) => void,
  limitMs = 1000,
): Promise<void> {
  if (!host) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), limitMs);
  });
  try {
    const settings = await Promise.race([host.get(), late]);
    if (settings) apply(settings);
  } catch (error) {
    console.warn('启动时读偏好设置失败，先按默认画', error);
  } finally {
    clearTimeout(timer);
  }
}

import { t } from '../i18n';
import type { DiagnosticsHost } from './editorHost';

/**
 * 没有宿主（浏览器里看界面、测试）时“关于 MagPDF”用的替身：只有软件名，没有各组件的版本，也没有第三方许可
 * 声明（那是安装版里程序旁边的文件）。导出诊断包要主进程来写文件，替身不提供，菜单里那一项不能用。
 */
export const mockAboutHost: Pick<DiagnosticsHost, 'about' | 'thirdPartyLicenses'> = {
  about: () =>
    Promise.resolve({
      name: t.app.name,
      version: t.about.previewVersion,
      copyright: t.app.name,
    }),
  thirdPartyLicenses: () => Promise.resolve(null),
};

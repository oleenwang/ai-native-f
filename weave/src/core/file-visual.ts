// 文件类型的视觉标识：图标 + 色调 + 类型名。
//
// 为什么要集中一份：之前 Pane 的行、FileList 的各个视图各写一套判断，
// 同一个 .png 在不同视图里可能长得不一样；而且只有 emoji、没有颜色，
// 一整屏文件看起来是同一片灰。
//
// 真实文件管理器的做法不是"换 emoji"，是**用颜色和形状建立可扫视的层次**：
//   - 文件夹一眼可见（它是最常点的东西）
//   - 图片/视频/音频 用暖亮色，代码/数据用冷色
//   - 不认识的类型落到中性灰，不要抢注意力
//
// 这里只做映射，不管渲染。CSS 负责把 tone 变成一个具体的颜色。

export type FileTone =
  | 'folder'
  | 'image'
  | 'video'
  | 'audio'
  | 'code'
  | 'doc'
  | 'sheet'
  | 'archive'
  | 'web'
  | 'app'
  | 'muted'

export interface FileVisual {
  icon: string
  tone: FileTone
  /** 给不认识的类型留一个短标签（扩展名），认识的就不显示，避免噪音 */
  badge?: string
}

const EXTENSIONS: Array<[FileTone, RegExp, string]> = [
  ['web', /\.(url|webloc|html?)$/i, '🌐'],
  ['image', /\.(jpg|jpeg|png|gif|webp|svg|avif|bmp|ico|tiff?)$/i, '🖼️'],
  ['video', /\.(mp4|mov|webm|mkv|avi|m4v)$/i, '🎬'],
  ['audio', /\.(mp3|wav|flac|ogg|m4a|aac)$/i, '🎵'],
  ['code', /\.(js|mjs|cjs|ts|tsx|jsx|py|rs|go|java|c|cc|cpp|h|hpp|cs|rb|php|sh|ps1|bat|cmd|css|scss|less|sql|toml|ya?ml)$/i, '🧩'],
  ['sheet', /\.(csv|tsv|xlsx?|ods|json|jsonl|xml)$/i, '📊'],
  ['doc', /\.(md|markdown|txt|pdf|docx?|rtf|epub|log)$/i, '📝'],
  ['archive', /\.(zip|7z|rar|tar|gz|tgz|bz2|xz)$/i, '🗜️'],
  ['app', /\.(exe|msi|dll|so|dylib|app|deb|rpm)$/i, '⚙️'],
]

const extOf = (name: string): string => {
  const dot = name.lastIndexOf('.')
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : ''
}

/**
 * 一个条目长什么样。
 *
 * @param name 文件名（目录也行，type 说了算）
 * @param type 'directory' | 'file' | 'other'
 */
export function fileVisual(name: string, type?: string): FileVisual {
  if (type === 'directory') return { icon: '📁', tone: 'folder' }
  for (const [tone, pattern, icon] of EXTENSIONS) {
    if (pattern.test(name)) return { icon, tone }
  }
  const ext = extOf(name)
  // 不认识的类型：保持中性，但把扩展名露出来 —— 用户至少知道这是什么
  return ext ? { icon: '📄', tone: 'muted', badge: ext.slice(0, 5) } : { icon: '📄', tone: 'muted' }
}

/** tone 对应的 CSS 类名，渲染层直接用。 */
export const toneClass = (tone: FileTone): string => `filerow__icon--${tone}`

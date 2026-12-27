/** 回应用的表情盘：按类分页，每类取常用的几十个。不引表情库，够点就行。 */
export type EmojiGroup = { id: string; label: string; icon: string; list: readonly string[] };

const split = (s: string) => s.split(' ');

export const EMOJI_GROUPS: readonly EmojiGroup[] = [
  { id: 'smileys', label: '表情', icon: '😀', list: split('😀 😃 😄 😁 😆 😅 🤣 😂 🙂 🙃 😉 😊 😇 🥰 😍 🤩 😘 😗 😚 😋 😛 😜 🤪 😝 🤗 🤭 🤫 🤔 🤐 🤨 😐 😑 😶 😏 😒 🙄 😬 😌 😔 😪 🤤 😴 😷 🤒 🤕 🥵 🥶 🥴 😵 🤯 🤠 🥳 😎 🤓 🧐 😕 😟 🙁 😮 😯 😲 😳 🥺 😦 😧 😨 😰 😥 😢 😭 😱 😖 😣 😞 😓 😩 😫 🥱 😤 😡 😠 🤬 😈 💀 💩 🤡 👻 👽 🤖') },
  { id: 'hands', label: '手势', icon: '👋', list: split('👍 👎 👌 🤌 🤏 ✌️ 🤞 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ 👋 🤚 🖐️ ✋ 🖖 👏 🙌 👐 🤲 🤝 🙏 ✍️ 💪 🫶 🫡 🫠 🫣 🫢 🤷 🙆 🙅 🙋 🙇 🤦 💁') },
  { id: 'hearts', label: '心', icon: '❤️', list: split('❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❣️ 💕 💞 💓 💗 💖 💘 💝 💟 ❤️‍🔥 💯 💢 💥 💫 💦 💨 🕳️ 💬 💭 💤') },
  { id: 'animals', label: '动物', icon: '🐱', list: split('🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🙈 🙉 🙊 🐔 🐧 🐦 🐤 🦆 🦉 🐺 🐴 🦄 🐝 🦋 🐌 🐞 🐢 🐍 🐙 🦀 🐠 🐬 🐳 🌸 🌹 🌻 🌷 🌱 🌲 🍀 🍁 🍄 🌈 ☀️ 🌙 ⭐ 🌟 ✨ ⚡ 🔥 ❄️ 🌊') },
  { id: 'food', label: '食物', icon: '🍎', list: split('🍎 🍊 🍋 🍌 🍉 🍇 🍓 🍒 🍑 🥭 🍍 🥥 🥝 🍅 🥑 🥦 🌽 🥕 🍞 🧀 🥚 🍳 🥓 🍔 🍟 🍕 🌭 🌮 🍜 🍝 🍣 🍱 🥟 🍚 🍙 🍦 🍰 🎂 🍩 🍪 🍫 🍬 ☕ 🍵 🧋 🍺 🍻 🥂 🍷') },
  { id: 'activity', label: '活动', icon: '⚽', list: split('⚽ 🏀 🏈 ⚾ 🎾 🏐 🏓 🏸 ⛳ 🎯 🎳 🎮 🎲 🧩 🎨 🎬 🎤 🎧 🎵 🎶 🎹 🎸 🎻 🏆 🥇 🥈 🥉 🏅 🎖️ 🎉 🎊 🎈 🎁 🎀 🪄 🏃 🚴 🏊 🧘') },
  { id: 'travel', label: '出行', icon: '🚗', list: split('🚗 🚕 🚙 🚌 🚎 🏎️ 🚓 🚑 🚒 🚲 🛵 🏍️ 🚂 🚄 🚇 ✈️ 🛫 🛬 🚀 🛸 🚁 ⛵ 🚢 ⚓ 🗺️ 🧭 🏔️ 🏕️ 🏖️ 🏝️ 🏠 🏢 🏥 🏫 🗼 🗽 🌉 🌃 🌅 🎡') },
  { id: 'objects', label: '物品', icon: '💡', list: split('💡 🔦 📱 💻 ⌨️ 🖥️ 🖨️ 🖱️ 💾 📷 📹 📺 📻 ⏰ ⏳ 📡 🔋 🔌 💰 💳 💎 🔧 🔨 🛠️ ⚙️ 🔑 🔒 🔓 📦 📫 📝 📌 📎 ✂️ 📁 📅 📊 📈 📉 📚 📖 🔖 🔍 🧪 💊') },
  { id: 'symbols', label: '符号', icon: '✅', list: split('✅ ☑️ ✔️ ❌ ❎ ➕ ➖ ❓ ❗ ‼️ ⁉️ ⭕ 🚫 ⛔ ⚠️ 🔴 🟠 🟡 🟢 🔵 🟣 ⚫ ⚪ 🔺 🔻 ▶️ ⏸️ ⏹️ 🔁 🔄 🆗 🆕 🆒 🔝 🔜 💲 ♻️ 🏁 🚩') },
];

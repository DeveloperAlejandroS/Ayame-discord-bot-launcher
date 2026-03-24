'use strict';

// Global EPIPE guard
process.on('uncaughtException', err => {
  if (err.code === 'EPIPE') return;          // normal pipe close on skip/stop
  if (err.code === 10008) return;            // Discord unknown message — already deleted
  if (err.status === 404) return;            // Discord 404s are non-fatal
  console.error('[Uncaught Exception]', err);
});

require('dotenv').config();
const { Client, GatewayIntentBits, Events } = require('discord.js');
const { setRandomStatus, NAME }             = require('./personality');
const { handleFreeGames, handleDeals }       = require('./games');
const {
  play, skip, stop, pause, resume,
  showQueue, loop, shuffle, nowPlaying, help,
  handleButton, getQueue,
} = require('./commands');

const PREFIX = '!';

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const COMMANDS = {
  play, skip, stop, pause, resume,
  queue:      showQueue,
  loop,
  shuffle,
  np:         nowPlaying,
  nowplaying: nowPlaying,
  help,
  freegames: handleFreeGames,
  deals:     handleDeals,
};

// ── Ready ─────────────────────────────────────────────────────────────────────

client.once(Events.ClientReady, () => {
  console.log(`🌸 ${NAME} is online as ${client.user.tag}`);
  setRandomStatus(client);
  setInterval(() => setRandomStatus(client), 5 * 60 * 1000);
});

// ── Messages ──────────────────────────────────────────────────────────────────

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  if (!message.guild) return;

  // ── Music commands ──────────────────────────────────────────────────────────
  if (message.content.startsWith(PREFIX)) {
    const [rawCmd, ...args] = message.content.slice(PREFIX.length).trim().split(/\s+/);
    const handler = COMMANDS[rawCmd.toLowerCase()];
    if (handler) {
      try {
        await handler(message, args);
      } catch (err) {
        console.error(`[Command: ${rawCmd}]`, err.message);
        message.reply({ content: 'Kyaa~! Something went wrong~ 🥺' }).catch(() => {});
      }
      return; // don't pass commands to chat handler
    }
  }


});

// ── Button interactions ───────────────────────────────────────────────────────

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isButton()) return;
  if (!interaction.customId.startsWith('player_')) return;
  try {
    await handleButton(interaction);
  } catch (err) {
    console.error('[Button Error]', err.message);
    interaction.reply({ content: 'Kyaa~! Something went wrong~ 🥺', ephemeral: true }).catch(() => {});
  }
});

// ── Error ─────────────────────────────────────────────────────────────────────

client.on(Events.Error, err => console.error('[Client Error]', err));

if (!process.env.DISCORD_TOKEN) {
  console.error('❌ DISCORD_TOKEN is missing.');
  process.exit(1);
}

// ── Launcher play trigger watcher ─────────────────────────────────────────────
const fs   = require('fs');
const path = require('path');
const TRIGGER = path.join(process.cwd(), '.play-trigger');

setInterval(async () => {
  if (!fs.existsSync(TRIGGER)) return;
  try {
    const query = fs.readFileSync(TRIGGER, 'utf8').trim();
    fs.unlinkSync(TRIGGER);
    if (!query) return;
    console.log(`[Launcher] Play trigger: ${query}`);
    // Find first guild with active voice + text channel
    for (const guild of client.guilds.cache.values()) {
      const voiceChannel = guild.voiceStates.cache.get(client.user.id)?.channel
        ?? guild.channels.cache.find(c => c.type === 2 && c.members.size > 0);
      const textChannel  = guild.channels.cache.find(c => c.type === 0 && c.permissionsFor(guild.members.me).has('SendMessages'));
      if (voiceChannel && textChannel) {
        const fakeMsg = {
          guildId: guild.id,
          guild,
          channel: textChannel,
          author: { username: 'Launcher', bot: false },
          member: { voice: { channel: voiceChannel } },
          reply: (d) => textChannel.send(d).catch(() => {}),
        };
        await play(fakeMsg, query.split(' ')).catch(e => console.error('[Launcher play]', e.message));
        break;
      }
    }
  } catch (err) {
    console.error('[Trigger]', err.message);
  }
}, 500);

client.login(process.env.DISCORD_TOKEN);
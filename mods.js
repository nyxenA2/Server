'use strict';

// Mods page in the launcher (GET /api/mods). appId = Steam app id (poster art);
// coop = the friends.js COOP_GAMES id when the launcher has invite controls for it.
// description/guide are shown under "Подробнее"; edit here + restart (or /api/admin/reload-games).
const mods = [
  {
    id: 're2r-coop',
    appId: '287290',
    game: 'Resident Evil Revelations 2',
    title: 'Co-op по сети',
    coop: 're2r',
    description:
      'Второй игрок управляет напарником по сети. Игра нужна только хосту, гость видит экран через Steam Remote Play. ' +
      'Трафик идёт через сервер Nova, IP друг друга не видны.',
    guide: [
      'Добавьте друг друга в друзья в лаунчере (раздел «Друзья»).',
      'Гость: скачайте архив мода и укажите в лаунчере re2coop_client.exe (кнопка в карточке мода).',
      'Хост: запустите игру с установленным модом, выберите друга в сети и нажмите «Пригласить друга».',
      'Гость принимает приглашение — клиент запустится сам (F12 ставит ввод на паузу).',
      'Хост приглашает друга в Steam: Shift+Tab → Remote Play Together. Загрузите миссию — напарник перейдёт к другу.',
    ],
  },
];

module.exports = mods;

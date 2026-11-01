type Locale = 'ru' | 'en'; // the launcher's and the website's Locale

export interface LegalSection {
  heading: string;
  body: string[];
}

export interface LegalDoc {
  title: string;
  updated: string;
  intro?: string;
  sections: LegalSection[];
}

// TODO: replace the [Legal Entity Name / Jurisdiction] placeholders before publishing.

export const TERMS: Record<Locale, LegalDoc> = {
  ru: {
    title: 'Условия использования и отказ от ответственности',
    updated: '4 октября 2026',
    intro:
      'Настоящий документ регулирует использование Nova Launcher — программы, разработанной и распространяемой [Название/реквизиты юридического лица] («мы», «Платформа»). Устанавливая, запуская или используя Nova Launcher, вы подтверждаете, что прочитали, поняли и приняли настоящие условия.',
    sections: [
      {
        heading: '1. Программа предоставляется «как есть»',
        body: [
          'Nova Launcher предоставляется на условиях «как есть» (AS IS) и «по мере доступности», без каких-либо гарантий, явных или подразумеваемых, включая (но не ограничиваясь) гарантии товарной пригодности, пригодности для конкретной цели, отсутствия ошибок, бесперебойной или безопасной работы.',
          'Мы не гарантируем, что программа будет работать без сбоев, будет совместима с вашим оборудованием или программным окружением, либо что она не вызовет конфликтов с другим установленным на устройстве программным обеспечением, включая антивирусное и защитное ПО.',
        ],
      },
      {
        heading: '2. Ограничение ответственности',
        body: [
          'В максимально допустимой применимым правом степени Платформа, её владельцы, разработчики и аффилированные лица не несут ответственности за любой прямой, косвенный, случайный, последующий, штрафной или сопутствующий ущерб, возникший в результате использования, установки, обновления, удаления или невозможности использования Nova Launcher, включая, но не ограничиваясь: потерю или повреждение данных, сбои или повреждение операционной системы, аппаратные сбои, нарушение или отключение работы стороннего защитного/антивирусного программного обеспечения, блокировку учётных записей в сторонних сервисах, упущенную выгоду.',
          'Отдельные функции программы, требующие повышенных прав (elevation) или изменяющие системные настройки (виртуальная сетевая карта для игры по сети, файлы в каталогах Steam, исключения антивируса для папок), вносят изменения в вашу операционную систему по вашему явному запросу. Вы самостоятельно оцениваете необходимость и риски использования таких функций и несёте полную ответственность за последствия их применения.',
        ],
      },
      {
        heading: '3. Ограничение размера компенсации (Cap of Liability)',
        body: [
          'Совокупная ответственность Платформы по любым претензиям, прямо или косвенно связанным с использованием Nova Launcher, вне зависимости от основания требования (договор, деликт или иное), ограничена: суммой $0 (ноль), если вы используете программу на бесплатном тарифе, либо суммой, фактически уплаченной вами Платформе за последние 12 (двенадцать) месяцев, предшествующих возникновению претензии — если вы пользуетесь платным тарифом.',
          'Данное ограничение не применяется в случаях, когда применимое право прямо запрещает подобное ограничение ответственности (например, в отношении грубой небрежности, умышленных действий или вреда жизни и здоровью).',
        ],
      },
      {
        heading: '4. Сторонний контент и компоненты',
        body: [
          'Nova Launcher устанавливает и запускает компоненты, моды и файлы игр, созданные третьими лицами (в том числе независимыми авторами модов и разработчиками игр и платформ). Платформа не является автором, соавтором или редактором их кода, скриптов, контента или функциональности и не проверяет их построчно сверх автоматизированной проверки на вредоносное ПО и базовой модерации.',
          'Ответственность за содержание, работоспособность, законность и последствия использования конкретного стороннего компонента, мода или игры несёт их правообладатель или автор.',
        ],
      },
      {
        heading: '5. Учётные записи и блокировки',
        body: [
          'Мы не несём ответственности за блокировку, ограничение или удаление вашей учётной записи в сторонних сервисах (играх, платформах, антивирусных сервисах), которые могут произойти в результате использования Nova Launcher.',
        ],
      },
      {
        heading: '6. Savings Clause (сохранение силы соглашения)',
        body: [
          'Если какое-либо положение настоящих условий будет признано компетентным судом недействительным, незаконным или не имеющим исковой силы, это не затрагивает действительность и исковую силу остальных положений, которые продолжают действовать в полном объёме. Недействительное положение заменяется положением, максимально близким по смыслу и экономическому эффекту к первоначальному, в допустимых законом пределах.',
        ],
      },
      {
        heading: '7. Делимость и применимое право (Severability & Governing Law)',
        body: [
          'Настоящие условия регулируются и толкуются в соответствии с законодательством [Юрисдикция], без учёта коллизионных норм. Все споры, вытекающие из настоящих условий или использования Nova Launcher, подлежат разрешению в судах компетентной юрисдикции по месту нахождения Платформы, если иное императивно не предусмотрено применимым законодательством о защите прав потребителей.',
        ],
      },
      {
        heading: '8. Изменения условий',
        body: [
          'Мы вправе изменять настоящие условия в любое время. Существенные изменения будут доведены до пользователей через приложение или сайт. Продолжение использования Nova Launcher после публикации изменений означает согласие с обновлёнными условиями.',
        ],
      },
    ],
  },
  en: {
    title: 'Terms of Service & Disclaimer',
    updated: 'October 4, 2026',
    intro:
      'This document governs your use of Nova Launcher — a software application developed and distributed by [Legal Entity Name] ("we", "the Platform"). By installing, launching, or using Nova Launcher, you confirm that you have read, understood, and accepted these terms.',
    sections: [
      {
        heading: '1. "AS IS" provision',
        body: [
          'Nova Launcher is provided "AS IS" and "as available", without warranties of any kind, express or implied, including but not limited to warranties of merchantability, fitness for a particular purpose, non-infringement, or error-free or uninterrupted operation.',
          'We do not warrant that the software will run without failures, will be compatible with your hardware or software environment, or that it will not conflict with other software installed on your device, including antivirus and security software.',
        ],
      },
      {
        heading: '2. Limitation of liability',
        body: [
          'To the maximum extent permitted by applicable law, the Platform, its owners, developers, and affiliates shall not be liable for any direct, indirect, incidental, special, consequential, punitive, or exemplary damages arising out of or related to the use, installation, update, removal, or inability to use Nova Launcher, including but not limited to: loss of or damage to data, operating system failure or corruption, hardware malfunction, disruption or disabling of third-party security/antivirus software, suspension of accounts on third-party services, or lost profits.',
          'Certain features of the software that require elevated privileges or modify system settings (a virtual network adapter for network play, files in Steam directories, antivirus exclusions for folders) make changes to your operating system at your explicit request. You are solely responsible for assessing the necessity and risk of using such features and bear full responsibility for the consequences.',
        ],
      },
      {
        heading: '3. Cap of liability',
        body: [
          'The Platform\'s total aggregate liability for any claim arising directly or indirectly from the use of Nova Launcher, regardless of the legal theory (contract, tort, or otherwise), is limited to: $0 (zero) if you use the software under the free tier, or the amount actually paid by you to the Platform in the 12 (twelve) months preceding the claim, if you use a paid tier.',
          'This limitation does not apply where applicable law expressly prohibits such a limitation of liability (for example, in respect of gross negligence, willful misconduct, or death or personal injury).',
        ],
      },
      {
        heading: '4. Third-party content and components',
        body: [
          'Nova Launcher installs and runs components, mods, and game files created by third parties (including independent mod authors and game and platform developers). The Platform is not the author, co-author, or editor of their code, scripts, content, or functionality, and does not review them line by line beyond automated malware scanning and baseline moderation.',
          'Responsibility for the content, functionality, legality, and consequences of using any specific third-party component, mod, or game rests with its rights holder or author.',
        ],
      },
      {
        heading: '5. Accounts and third-party bans',
        body: [
          'We are not responsible for any suspension, restriction, or termination of your account on third-party services (games, platforms, antivirus vendors) that may result from using Nova Launcher.',
        ],
      },
      {
        heading: '6. Savings clause',
        body: [
          'If any provision of these terms is held by a court of competent jurisdiction to be invalid, illegal, or unenforceable, that determination shall not affect the validity or enforceability of the remaining provisions, which shall continue in full force and effect. The invalid provision shall be replaced with a valid provision that most closely reflects the original intent and economic effect, to the extent permitted by law.',
        ],
      },
      {
        heading: '7. Severability & Governing Law',
        body: [
          'These terms are governed by and construed in accordance with the laws of [Jurisdiction], without regard to its conflict-of-law principles. Any dispute arising out of these terms or the use of Nova Launcher shall be resolved in the competent courts of the Platform\'s place of business, except where applicable consumer-protection law mandates otherwise.',
        ],
      },
      {
        heading: '8. Changes to these terms',
        body: [
          'We may modify these terms at any time. Material changes will be communicated through the app or the website. Continued use of Nova Launcher after changes are published constitutes acceptance of the updated terms.',
        ],
      },
    ],
  },
};

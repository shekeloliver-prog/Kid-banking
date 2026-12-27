// "Money Smarts": short lessons with a three-question quiz. They teach habits (needs vs. wants, saving, giving,
// staying safe) and never touch anyone's balance. Scoring happens here, so the right answers are only revealed
// after an attempt; a kid can retry as often as they like (a little less than a dozen times a day).

import { HttpError } from './util.js';
import { dateInZone, addDays } from './dates.js';

export const PASS_RATIO = 2 / 3;
const MAX_ATTEMPTS_PER_LESSON_PER_DAY = 12;

export const LESSONS = [
  {
    key: 'needs-wants',
    track: 'basics',
    emoji: '🍎',
    title: 'Needs vs. wants',
    blurb: 'What you must have, and what is just nice to have.',
    minutes: 2,
    learn: [
      'A need is something you must have to be safe and healthy, like food, a place to live, and warm clothes.',
      'A want is something that would be fun or nice, like a new game or the fanciest sneakers.',
      'Smart spenders cover their needs first. Wants are great too, as long as there is room for them.',
    ],
    questions: [
      { q: 'Which one is a NEED?', options: ['A video game', 'Dinner tonight', 'A toy robot'], answer: 1, why: 'Food keeps you healthy. Games and toys are wants.' },
      { q: 'You want a new toy, but your shoes have a hole in them. What should come first?', options: ['The toy', 'The shoes', 'Neither, ever'], answer: 1, why: 'Shoes you can wear are a need. The toy can wait.' },
      { q: 'Wants are…', options: ['Always bad', 'Fine, once needs are covered', 'The same as needs'], answer: 1, why: 'Wants make life fun. Just take care of needs first.' },
    ],
  },
  {
    key: 'why-save',
    track: 'basics',
    emoji: '🐷',
    title: 'Why we save',
    blurb: 'Keep some for later so you are ready for surprises.',
    minutes: 2,
    learn: [
      'Saving means keeping some of your money instead of spending all of it right away.',
      'Savings help you buy bigger things that cost more than one allowance, and they help when something unexpected comes up.',
      'A good habit: set aside a little every time you get money, even if it is small.',
    ],
    questions: [
      { q: 'What does saving mean?', options: ['Spending it all today', 'Keeping some for later', 'Giving it all away'], answer: 1, why: 'Saving is keeping money for later.' },
      { q: 'You get your allowance. Which is the best saving habit?', options: ['Set a little aside each time', 'Wait until you have lots', 'Spend it before it is gone'], answer: 0, why: 'Small amounts add up when you do it every time.' },
      { q: 'Why do people keep emergency savings?', options: ['For surprises', 'To look rich', 'Because spending is forbidden'], answer: 0, why: 'Surprises happen, and savings help you handle them.' },
    ],
  },
  {
    key: 'goals',
    track: 'basics',
    emoji: '🎯',
    title: 'Setting a goal',
    blurb: 'Pick something you want and make a plan to get there.',
    minutes: 3,
    learn: [
      'A savings goal is something specific you are saving up for, like a bike or a game.',
      'Write down the price, then work out how much you need to put away each week.',
      'Seeing your progress fill up keeps you going. Celebrate when you get there!',
    ],
    questions: [
      { q: 'Which is the best goal?', options: ['“Get stuff”', '“A $60 scooter by summer”', '“Be rich”'], answer: 1, why: 'A goal with a price and a time is easy to plan for.' },
      { q: 'A skateboard costs $40 and you can save $5 a week. How many weeks will it take?', options: ['4 weeks', '8 weeks', '10 weeks'], answer: 1, why: '$40 ÷ $5 = 8 weeks.' },
      { q: 'What helps you stick with a goal?', options: ['Hiding the plan', 'Watching your progress', 'Changing the goal every day'], answer: 1, why: 'Seeing progress keeps you motivated.' },
    ],
  },
  {
    key: 'smart-spend',
    track: 'basics',
    emoji: '🛍️',
    title: 'Spend smart',
    blurb: 'Compare, wait a day, and get the most for your money.',
    minutes: 3,
    learn: [
      'Before you buy, ask: do I really want this, and will I still want it tomorrow?',
      'Compare prices. The same thing can cost different amounts in different places.',
      'Once you spend money it is gone, so spending on something you truly enjoy beats lots of little impulse buys.',
    ],
    questions: [
      { q: 'You see something shiny and want it right now. What is a smart move?', options: ['Buy it immediately', 'Wait a day and decide', 'Borrow from a friend'], answer: 1, why: 'Waiting a day shows whether you still want it.' },
      { q: 'Two stores sell the same notebook. One costs $3 and the other $5. Which is the better deal?', options: ['The $5 one', 'The $3 one', 'It does not matter'], answer: 1, why: 'Same notebook, lower price: you keep $2.' },
      { q: 'An impulse buy is…', options: ['A planned purchase', 'Something you buy suddenly without thinking', 'A sale item'], answer: 1, why: 'Impulse means you did not plan it.' },
    ],
  },
  {
    key: 'earning',
    track: 'basics',
    emoji: '🧹',
    title: 'Earning money',
    blurb: 'Money comes from work, effort and good ideas.',
    minutes: 2,
    learn: [
      'People earn money by working: they help others, make things, or solve problems.',
      'At home, chores are practice at doing a job well and finishing what you promised.',
      'Money you earn feels different from money you are given, and it is worth looking after.',
    ],
    questions: [
      { q: 'How do grown-ups mostly get money?', options: ['They find it', 'They work at a job', 'They wish for it'], answer: 1, why: 'Most people earn money by working.' },
      { q: 'Why is doing a chore a good practice for a job?', options: ['You learn to finish what you promised', 'You get out of homework', 'Nobody checks it'], answer: 0, why: 'Reliability is the biggest part of any job.' },
      { q: 'Which is a way a kid could earn money?', options: ['Walking a neighbor’s dog (with permission)', 'Taking things that are not theirs', 'Waiting for it to appear'], answer: 0, why: 'Helping others, safely and with a grown-up’s okay, is real work.' },
    ],
  },
  {
    key: 'giving',
    track: 'basics',
    emoji: '🎁',
    title: 'Sharing & giving',
    blurb: 'Money can help other people too.',
    minutes: 2,
    learn: [
      'Giving means sharing some of what you have to help someone else or a cause you care about.',
      'You do not need much to give. A little can make a real difference, and so can your time.',
      'Many families set aside a small share for giving, just like a share for saving.',
    ],
    questions: [
      { q: 'Which is a way to give?', options: ['Donating to an animal shelter', 'Hiding your money', 'Buying more for yourself'], answer: 0, why: 'Helping a cause you care about is giving.' },
      { q: 'You only have a little money. Can you still give?', options: ['No, you need a lot', 'Yes, a little still helps', 'Only on birthdays'], answer: 1, why: 'Small gifts matter, and so does your time.' },
      { q: 'Besides money, what else can you give?', options: ['Your time and help', 'Nothing else', 'Only things you bought'], answer: 0, why: 'Helping out is a gift too.' },
    ],
  },
  {
    key: 'safe',
    track: 'basics',
    emoji: '🔐',
    title: 'Keeping money safe',
    blurb: 'Protect your PIN and say no to tricks.',
    minutes: 3,
    learn: [
      'Your PIN is a secret. Never share it with friends, and never type it where someone is watching.',
      'If an online message promises free money or asks for your password, it is a trick. Show a grown-up.',
      'Tell a parent right away if something looks wrong. Checking your activity often helps you spot mistakes.',
    ],
    questions: [
      { q: 'A friend asks for your PIN so they can “check” your account. What do you do?', options: ['Tell them', 'Keep it secret', 'Write it on your hand'], answer: 1, why: 'A PIN is private, even from friends.' },
      { q: 'A pop-up says “You won $1,000! Type your password!” What is it?', options: ['A real prize', 'A trick', 'A school notice'], answer: 1, why: 'Free-money messages are tricks. Show a grown-up.' },
      { q: 'You notice a purchase you do not remember. What now?', options: ['Ignore it', 'Tell a parent', 'Delete the app'], answer: 1, why: 'Telling a parent helps sort it out fast.' },
    ],
  },
  {
    key: 'planning',
    track: 'basics',
    emoji: '🗺️',
    title: 'Plan before you spend',
    blurb: 'A simple plan makes your money go further.',
    minutes: 3,
    learn: [
      'A budget is just a plan for your money: some to spend, some to save, some to give.',
      'Try splitting what you get into parts as soon as it arrives, before it disappears.',
      'Check in on your plan now and then. If something changes, change your plan.',
    ],
    questions: [
      { q: 'What is a budget?', options: ['A plan for your money', 'A kind of bank', 'A prize'], answer: 0, why: 'A budget is simply a plan.' },
      { q: 'When is the best time to decide how to split your money?', options: ['When it arrives', 'After it is spent', 'Never'], answer: 0, why: 'Planning first keeps you in control.' },
      { q: 'You planned to spend $10 but you have only $6 left. What is a smart choice?', options: ['Spend $10 anyway', 'Change the plan to fit $6', 'Pretend you have more'], answer: 1, why: 'Adjust the plan to fit what you really have.' },
    ],
  },
  // ── Level 2: a second set once the basics are done (still open to everyone) ──
  {
    key: 'change',
    emoji: '🪙',
    title: 'Counting change',
    blurb: 'Check what you get back when you pay.',
    minutes: 3,
    track: 'next',
    learn: [
      'Change is what you get back when you pay with more than the price. Subtract the price from what you handed over.',
      'To make it easy, count up from the price: $3.50 to $4 is 50 cents, then to $5 is another dollar.',
      'Check your change before you walk away. Everyone makes mistakes, even cashiers.',
    ],
    questions: [
      { q: 'You buy a $3.50 snack with a $5 bill. How much change do you get?', options: ['$1.00', '$1.50', '$2.50'], answer: 1, why: '$5.00 − $3.50 = $1.50.' },
      { q: 'You pay with a $10 bill for a $6.25 book. What is your change?', options: ['$3.75', '$4.25', '$3.25'], answer: 0, why: '$10.00 − $6.25 = $3.75.' },
      { q: 'Why should you check your change?', options: ['Mistakes can happen', 'Cashiers always cheat', 'It is rude not to'], answer: 0, why: 'A quick check catches honest mistakes.' },
    ],
  },
  {
    key: 'percent',
    emoji: '🏷️',
    title: 'Sales and percents',
    blurb: 'Work out what “10% off” really means.',
    minutes: 3,
    track: 'next',
    learn: [
      'A percent is a part out of 100. 10% off means you pay 90% of the price.',
      'A fast trick for 10%: move the decimal one place. 10% of $40 is $4.',
      '50% off is half price. Comparing the final prices is the best way to find the better deal.',
    ],
    questions: [
      { q: 'A $20 game is 10% off. How much do you save?', options: ['$1', '$2', '$10'], answer: 1, why: '10% of $20 is $2.' },
      { q: 'A $40 jacket is 50% off. What is the new price?', options: ['$20', '$30', '$10'], answer: 0, why: 'Half of $40 is $20.' },
      { q: 'Which is the best deal?', options: ['$28 with no discount', '$30 with 10% off', '$29 with 5% off'], answer: 1, why: '$30 minus $3 is $27, lower than $28 or about $27.55.' },
    ],
  },
  {
    key: 'ads',
    emoji: '📺',
    title: 'Ads and persuasion',
    blurb: 'Ads want you to buy. Think before you do.',
    minutes: 3,
    track: 'next',
    learn: [
      'Ads are made to make you want things. They use famous faces, bright colours and words like “limited time!”.',
      'Rushing is a trick. A good choice still looks good after you take a moment to think.',
      'Ask: do I really need this? Who made this ad, and why?',
    ],
    questions: [
      { q: '“Only 2 left! Buy now!” What is the ad trying to do?', options: ['Help you think carefully', 'Make you hurry', 'Teach you math'], answer: 1, why: 'Pressure to hurry is a classic ad trick.' },
      { q: 'A famous athlete wears the sneakers in the ad. Does that make them better for you?', options: ['Always', 'Not necessarily', 'Only if they are expensive'], answer: 1, why: 'A famous face does not change how the shoes fit or last.' },
      { q: 'What is a smart question to ask after seeing an ad?', options: ['Do I really need this?', 'How fast can I buy it?', 'What will my friends say?'], answer: 0, why: 'Asking if you need it puts you back in charge.' },
    ],
  },
  {
    key: 'borrow',
    emoji: '🤝',
    title: 'Borrowing and paying back',
    blurb: 'Keep promises when money changes hands.',
    minutes: 3,
    track: 'next',
    learn: [
      'Borrowing means getting something now with a promise to give it back later.',
      'Say exactly when you will pay back, and then do it. Forgetting can hurt a friendship.',
      'The best plan is to save a little ahead so you rarely need to borrow at all.',
    ],
    questions: [
      { q: 'A friend lends you $5. What is the best way to handle it?', options: ['Pay it back when you said you would', 'Wait until they ask', 'Forget about it'], answer: 0, why: 'Keeping your word keeps the trust.' },
      { q: 'Why is it smart to write down borrowing and lending?', options: ['So both people remember', 'To get more money', 'It is a rule for kids only'], answer: 0, why: 'Memories fade, notes do not.' },
      { q: 'What can you do so you do not need to borrow?', options: ['Save a little ahead of time', 'Spend faster', 'Hide your wallet'], answer: 0, why: 'A small cushion means no asking.' },
    ],
  },
  {
    key: 'value',
    emoji: '⚖️',
    title: 'Quality vs. price',
    blurb: 'The cheapest is not always the best deal.',
    minutes: 3,
    track: 'next',
    learn: [
      'A $5 pen that breaks in a day costs more than a $10 pen that lasts a year.',
      'Think about “cost per use”: the price divided by how many times you will use it.',
      'Good value is something you will use a lot and that lasts.',
    ],
    questions: [
      { q: 'A $5 backpack breaks in a month. A $20 one lasts 2 years. Which is the better value?', options: ['The $5 one', 'The $20 one', 'Neither'], answer: 1, why: 'The $20 bag costs far less per month of use.' },
      { q: 'What does “cost per use” mean?', options: ['The price divided by how many times you use it', 'The price on the tag', 'How popular it is'], answer: 0, why: 'More uses means a lower cost each time.' },
      { q: 'Which is probably the best value?', options: ['A toy you will play with every day', 'A toy you will forget in a week', 'A toy you never really wanted'], answer: 0, why: 'Things you use a lot give you the most for your money.' },
    ],
  },
  {
    key: 'share-cost',
    emoji: '🍕',
    title: 'Splitting costs fairly',
    blurb: 'Share a bill without arguments.',
    minutes: 2,
    track: 'next',
    learn: [
      'When friends share a cost, like pizza or a gift, split it fairly: the total divided by the number of people.',
      'Agree on how to split before you buy, so nobody is surprised.',
      'If one person ate more or gave more, talk about it kindly.',
    ],
    questions: [
      { q: 'A pizza costs $12 and 3 friends split it equally. How much does each pay?', options: ['$3', '$4', '$6'], answer: 1, why: '$12 ÷ 3 = $4.' },
      { q: 'Four friends buy a $20 gift together. How much does each pay?', options: ['$4', '$5', '$10'], answer: 1, why: '$20 ÷ 4 = $5.' },
      { q: 'When should friends agree how to split a cost?', options: ['Before buying', 'After the bill comes', 'Never'], answer: 0, why: 'Agreeing first avoids awkward surprises.' },
    ],
  },
  {
    key: 'skills',
    emoji: '🛠️',
    title: 'Skills that earn',
    blurb: 'What you can do is worth something.',
    minutes: 3,
    track: 'next',
    learn: [
      'People are paid for what they can do: fixing, cooking, drawing, coding, teaching, helping.',
      'Practice makes a skill stronger, and a stronger skill can earn more.',
      'You can start small and safely, like helping neighbours or running a lemonade stand with a grown-up.',
    ],
    questions: [
      { q: 'Which can help someone earn more over time?', options: ['Learning a useful skill', 'Waiting for luck', 'Spending more'], answer: 0, why: 'Skills are worth more the better you get.' },
      { q: 'Which is a safe way for a kid to practise earning?', options: ['Selling lemonade with a grown-up', 'Talking to strangers online', 'Taking money from home'], answer: 0, why: 'With a grown-up, a stand is a safe first job.' },
      { q: 'What usually happens when you practise a skill?', options: ['You get better', 'Nothing changes', 'You have to stop'], answer: 0, why: 'Practice is how every expert started.' },
    ],
  },
  {
    key: 'scams',
    emoji: '🎣',
    title: 'Spotting scams',
    blurb: 'Learn the tricks so they do not work on you.',
    minutes: 3,
    track: 'next',
    learn: [
      'Scams try to trick you into giving away money or secrets.',
      'Warning signs: too good to be true, a rush, asking for passwords, PINs or gift cards, or a message from someone you do not know.',
      'If something feels off: stop, do not click, and tell a grown-up.',
    ],
    questions: [
      { q: 'A message says “Click to claim your free prize NOW!” What do you do?', options: ['Click quickly', 'Ignore it and tell a grown-up', 'Send it to friends'], answer: 1, why: 'Surprise prizes that rush you are scams.' },
      { q: 'Which is a scam warning sign?', options: ['It asks for your password', 'It says hello politely', 'It sends a birthday card'], answer: 0, why: 'Real helpers never ask for your password.' },
      { q: 'A stranger online asks for gift card numbers. What do you do?', options: ['Never share them', 'Share if they say please', 'Share half'], answer: 0, why: 'Gift card numbers are like cash. Never send them.' },
    ],
  },
  // ───────── Level 3: bigger ideas ─────────
  {
    key: 'budget',
    track: 'pro',
    emoji: '📋',
    title: 'Making a budget',
    blurb: 'A plan for where your money goes.',
    minutes: 3,
    learn: [
      'A budget is a plan for your money: how much is coming in, and where you want it to go.',
      'An easy way to start is to split what you get into saving, spending and giving. Decide the split before you spend.',
      'Check your plan now and then. If you keep running out early, change the plan, not just the spending.',
    ],
    questions: [
      { q: 'What is a budget?', options: ['A plan for where your money will go', 'A list of things you can never buy', 'A kind of bank account'], answer: 0, why: 'A budget is a plan you make before you spend.' },
      { q: 'You get $10. Which one is a budget?', options: ['Spend it all at the first shop', 'Decide: $4 to spend, $4 to save, $2 to give', 'Hide it and forget about it'], answer: 1, why: 'Deciding where each part goes ahead of time is a budget.' },
      { q: 'You always run out of money before your next allowance. What helps most?', options: ['Ignore it', 'Look at your plan and change it', 'Borrow from a friend every time'], answer: 1, why: 'If a plan keeps failing, adjust the plan.' },
    ],
  },
  {
    key: 'unit-price',
    track: 'pro',
    emoji: '🏷️',
    title: 'Comparing prices',
    blurb: 'Find the better deal, not just the lower price.',
    minutes: 3,
    learn: [
      'A bigger pack often costs less per piece. To compare, divide the price by how many you get. That is the unit price.',
      'A “SALE” sign does not always mean a good deal. Compare with other shops, and ask whether you really need it.',
      'The cheapest thing is not always the best: if it breaks quickly, you pay again.',
    ],
    questions: [
      { q: 'A 6-pack costs $3 and a 12-pack costs $5. Which costs less per item?', options: ['The 6-pack', 'The 12-pack', 'They are exactly the same'], answer: 1, why: '$3 ÷ 6 is 50¢ each, and $5 ÷ 12 is about 42¢ each.' },
      { q: 'A tag says “SALE!” What should you do?', options: ['Buy it right away', 'Compare the price and ask if you need it', 'Buy two to be safe'], answer: 1, why: 'A sale is only a good deal if the price is good and you need it.' },
      { q: 'A $4 pen breaks in a day. A $9 pen lasts a year. Which is the better deal?', options: ['The $4 pen, always', 'The $9 pen, because it lasts', 'You can never tell'], answer: 1, why: 'Something that lasts can cost less over time.' },
    ],
  },
  {
    key: 'trade-offs',
    track: 'pro',
    emoji: '⚖️',
    title: 'Trade-offs',
    blurb: 'Choosing one thing means not choosing another.',
    minutes: 3,
    learn: [
      'You cannot spend the same money twice. Choosing one thing means giving up the others you could have bought.',
      'What you give up is called the opportunity cost. Thinking about it helps you pick what matters most.',
      'Time works the same way: an hour of games is an hour you do not spend on something else.',
    ],
    questions: [
      { q: 'You have $10 and want a book ($10) and a game ($10). What happens if you buy the book?', options: ['You still have the game money', 'You cannot buy the game with that $10', 'The game gets cheaper'], answer: 1, why: 'The same money cannot be spent twice.' },
      { q: 'What is “opportunity cost”?', options: ['The price on the tag', 'What you give up when you choose something', 'A fee the shop adds'], answer: 1, why: 'It is the thing you could have had instead.' },
      { q: 'Which shows good thinking about trade-offs?', options: ['Buying the first thing you see', 'Asking what else you could do with that money', 'Never spending anything'], answer: 1, why: 'Comparing choices before you decide is the whole idea.' },
    ],
  },
  {
    key: 'banks',
    track: 'pro',
    emoji: '🏦',
    title: 'How banks work',
    blurb: 'Where money is kept safe, and what banks do with it.',
    minutes: 3,
    learn: [
      'A bank keeps money safe for people, and you can take your money out when you need it.',
      'Banks also lend money to other people. Borrowers pay a fee for that, called interest, and that is how banks earn money.',
      'Keep your PIN and passwords secret. They are what keeps an account safe.',
    ],
    questions: [
      { q: 'What is a bank for?', options: ['Keeping money safe', 'Making toys', 'Choosing your allowance'], answer: 0, why: 'Keeping money safe is the first job of a bank.' },
      { q: 'Why do people borrow from a bank?', options: ['To buy something now and pay it back over time', 'Because borrowing is free', 'Because banks give money away'], answer: 0, why: 'Borrowers pay the money back, plus a fee called interest.' },
      { q: 'Who should know your bank PIN?', options: ['Only you (and a trusted parent)', 'Your friends', 'Anyone who asks nicely'], answer: 0, why: 'A PIN is a secret. Sharing it puts your money at risk.' },
    ],
  },
  {
    key: 'tiny-business',
    track: 'pro',
    emoji: '🍋',
    title: 'A tiny business',
    blurb: 'Costs, prices and profit, with a lemonade stand.',
    minutes: 3,
    learn: [
      'A business sells something for more than it costs to make. The money left over is called profit.',
      'If you spend $20 on lemons and cups and sell $50 of lemonade, your profit is $30.',
      'Charge less than it costs and you lose money. Good businesses also treat customers well so they come back.',
    ],
    questions: [
      { q: 'You spend $10 on supplies and sell $25 of cookies. What is your profit?', options: ['$10', '$15', '$35'], answer: 1, why: '$25 − $10 = $15.' },
      { q: 'What happens if you sell something for less than it cost you?', options: ['You make a profit', 'You lose money', 'Nothing changes'], answer: 1, why: 'Selling below cost means you end up with less than you started.' },
      { q: 'Which helps a small business most?', options: ['Happy customers who come back', 'Hiding the prices', 'Changing the price every minute'], answer: 0, why: 'Customers who come back are the heart of a business.' },
    ],
  },
  {
    key: 'risk-luck',
    track: 'pro',
    emoji: '🎲',
    title: 'Risk and luck',
    blurb: 'Why games of chance are not a way to get rich.',
    minutes: 3,
    learn: [
      'Some things are a gamble: you might win, but you can also lose, and the odds are usually against you.',
      'Lotteries and games of chance are built so that the people who run them come out ahead over time.',
      'Saving a little regularly is a slower but steadier way to build up money than hoping for luck.',
    ],
    questions: [
      { q: 'A game says “Win big! Just pay $5 to play.” What is the safest thinking?', options: ['I will surely win', 'I might lose my $5, and the odds are against me', 'Playing more makes winning certain'], answer: 1, why: 'Games of chance are built so most players lose.' },
      { q: 'Who usually comes out ahead in games of chance over time?', options: ['The people who run the game', 'Everyone equally', 'The people who play the most'], answer: 0, why: 'The game is set up in the organisers’ favour.' },
      { q: 'Which is a steadier way to grow your money?', options: ['Saving a little each time', 'Betting it all on one game', 'Waiting for a miracle'], answer: 0, why: 'Small, regular saving adds up without relying on luck.' },
    ],
  },
  {
    key: 'why-prices-change',
    track: 'pro',
    emoji: '📈',
    title: 'Why prices change',
    blurb: 'Why things cost more (or less) than before.',
    minutes: 3,
    learn: [
      'Prices go up and down. When lots of people want something and there is not much of it, the price tends to rise.',
      'Over many years, most prices creep up. This is called inflation. It means the same money buys a little less later.',
      'That is one reason to compare prices, and to ask whether shopping around or waiting could save you money.',
    ],
    questions: [
      { q: 'Lots of people want a toy and there are very few left. What usually happens to the price?', options: ['It goes up', 'It goes down', 'It disappears'], answer: 0, why: 'High demand and few items usually push prices up.' },
      { q: 'What is inflation?', options: ['Prices slowly rising over time', 'A shop closing down', 'A type of savings account'], answer: 0, why: 'Inflation is the slow rise of prices over the years.' },
      { q: 'If prices rise over many years, the same $10 later usually buys…', options: ['A little less', 'A lot more', 'Exactly the same, always'], answer: 0, why: 'Rising prices mean each dollar buys a bit less.' },
    ],
  },
  {
    key: 'taxes',
    track: 'pro',
    emoji: '🏛️',
    title: 'Taxes',
    blurb: 'How shared money pays for things we all use.',
    minutes: 3,
    learn: [
      'Taxes are money that people and businesses pay to the government. They are not kept by one person.',
      'Taxes pay for things we share: roads, schools, libraries, parks, firefighters and more.',
      'A bit added at the till (sales tax in many places), or take-home pay that is lower than a job’s pay, is usually taxes.',
    ],
    questions: [
      { q: 'What are taxes used for?', options: ['Shared things like roads and schools', 'Only for the government to keep', 'Buying toys for kids'], answer: 0, why: 'Taxes pay for things many people use together.' },
      { q: 'Which of these is usually paid for with taxes?', options: ['A public library', 'A pizza at a restaurant', 'Your own bike'], answer: 0, why: 'Libraries are shared and funded by taxes.' },
      { q: 'A shirt is $20 on the tag but $21.60 at the till. What probably explains the extra?', options: ['Sales tax', 'A prize', 'The shirt grew'], answer: 0, why: 'In many places, sales tax is added at the till.' },
    ],
  },
];

// Spread the right answers over A, B and C (the same way on every server, so scoring never depends on which instance answers).
for (const l of LESSONS) {
  l.questions.forEach((x, qi) => {
    const want = (l.key.length + qi * 2 + l.key.charCodeAt(0)) % 3;
    const shift = (want - x.answer + 3) % 3;
    x.options = x.options.map((_, i, all) => all[(i - shift + 3) % 3]);
    x.answer = want;
  });
}

const BY_KEY = new Map(LESSONS.map((l) => [l.key, l]));

/** Number of consecutive days, ending today (or yesterday, so a streak survives until the day is over). */
export function streakOf(days, today) {
  const have = new Set(days);
  let day = have.has(today) ? today : addDays(today, -1);
  let n = 0;
  while (have.has(day)) {
    n++;
    day = addDays(day, -1);
  }
  return n;
}

export function createLessons(core) {
  const { q, atomic, getUser, parentZone, clock } = core;

  const notFound = () => new HttpError(404, 'not_found', "That lesson wasn't found.");
  const zoneToday = async (kidId) => {
    const kid = await getUser(kidId);
    return dateInZone(clock(), await parentZone(kid));
  };

  /** Days (kid's calendar, parent's time zone) on which a lesson was passed, newest first. */
  const passedDays = async (kidId) => (await q('SELECT DISTINCT day FROM lesson_attempts WHERE kid_id = ? AND passed = 1 ORDER BY day DESC LIMIT 400').all(kidId)).map((r) => r.day);

  async function streakFor(kidId) {
    const today = await zoneToday(kidId);
    return streakOf(await passedDays(kidId), today);
  }

  async function lessonsFor(kidId) {
    const today = await zoneToday(kidId);
    const [best, days] = await Promise.all([
      q(
        `SELECT lesson_key, MAX(correct) AS best, MAX(total) AS total, MAX(passed) AS passed, COUNT(*) AS attempts
         FROM lesson_attempts WHERE kid_id = ? GROUP BY lesson_key`,
      ).all(kidId),
      passedDays(kidId),
    ]);
    const by = new Map(best.map((r) => [r.lesson_key, r]));
    const lessons = LESSONS.map((l) => {
      const r = by.get(l.key);
      return {
        key: l.key,
        emoji: l.emoji,
        title: l.title,
        blurb: l.blurb,
        minutes: l.minutes,
        track: l.track,
        questions: l.questions.length,
        passed: !!r?.passed,
        bestCorrect: r?.best ?? null,
        attempts: r?.attempts ?? 0,
      };
    });
    return {
      lessons,
      passedCount: lessons.filter((l) => l.passed).length,
      total: lessons.length,
      streak: streakOf(days, today),
      doneToday: days[0] === today,
    };
  }

  /** The lesson as the kid should see it before answering — no answers. */
  function lessonDetail(key) {
    const l = BY_KEY.get(key);
    if (!l) throw notFound();
    return {
      key: l.key,
      emoji: l.emoji,
      title: l.title,
      minutes: l.minutes,
      learn: l.learn,
      questions: l.questions.map((x) => ({ q: x.q, options: x.options })),
      passMark: Math.ceil(l.questions.length * PASS_RATIO),
    };
  }

  async function submitLesson(kidId, key, answers) {
    const l = BY_KEY.get(key);
    if (!l) throw notFound();
    if (!Array.isArray(answers) || answers.length !== l.questions.length || !answers.every((a, i) => Number.isInteger(a) && a >= 0 && a < l.questions[i].options.length)) {
      throw new HttpError(400, 'invalid', 'Answer every question first.');
    }
    return atomic(async () => {
      const kid = await getUser(kidId);
      const today = dateInZone(clock(), await parentZone(kid));
      const tries = (await q('SELECT COUNT(*) AS n FROM lesson_attempts WHERE kid_id = ? AND lesson_key = ? AND day = ?').get(kidId, key, today)).n;
      if (tries >= MAX_ATTEMPTS_PER_LESSON_PER_DAY) {
        throw new HttpError(429, 'enough_for_today', 'That is plenty of tries for today. Come back tomorrow!');
      }
      const results = l.questions.map((x, i) => ({ correct: answers[i] === x.answer, answer: x.answer, why: x.why }));
      const correct = results.filter((r) => r.correct).length;
      const total = results.length;
      const passed = correct / total >= PASS_RATIO;
      const beforeStreak = streakOf(await passedDays(kidId), today);
      const levelBefore = await core.progress.levelOf(kidId);
      await q('INSERT INTO lesson_attempts (kid_id, lesson_key, correct, total, passed, day, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        kidId,
        key,
        correct,
        total,
        passed ? 1 : 0,
        today,
        clock().toISOString(),
      );
      const newBadges = await core.badges.awardBadges(kidId);
      const progress = await lessonsFor(kidId);
      const now = await core.progress.snapshot(kidId);
      return {
        correct,
        total,
        passed,
        results,
        streak: progress.streak,
        streakGrew: progress.streak > beforeStreak,
        passedCount: progress.passedCount,
        totalLessons: progress.total,
        newBadges,
        xp: now.xp,
        levelUp: now.level > levelBefore ? { level: now.level, name: now.name, emoji: now.emoji } : null,
      };
    });
  }

  return { lessonsFor, lessonDetail, submitLesson, streakFor };
}

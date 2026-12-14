import { $, api, login, show } from './client.js';
const query = location.search;
async function load() {
  try {
    const { bot, client } = await api('consent' + query);
    $('name').textContent = bot.label + '（@' + bot.id + ' / ' + client + '）';
    $('loginForm').hidden = true;
    $('approval').hidden = false;
  } catch (e) {
    if (e.status === 401) $('loginForm').hidden = false;
    else show($('error'), e.message);
  }
}
async function decide(approve) {
  $('deny').disabled = $('approve').disabled = true;
  try {
    const { redirect } = await api('consent', { query, approve });
    location.replace(redirect);
  } catch (e) {
    show($('error'), e.message);
    $('deny').disabled = $('approve').disabled = false;
  }
}
$('deny').onclick = () => decide(false);
$('approve').onclick = () => decide(true);
login(load, $('error'));
load();

import { createApp } from 'vue';
import App from './App.vue';
import { createInterfaceI18n } from './locales';
import './style.css';

createApp(App).use(createInterfaceI18n()).mount('#app');

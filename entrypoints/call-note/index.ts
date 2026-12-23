import { attachNoteEditor } from "./editor";
import "./style.css";

document.documentElement.lang = chrome.i18n.getUILanguage();
attachNoteEditor(window);

import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/inter/700.css";
import "@fontsource/jetbrains-mono/400.css";
import App from "./App";
import { installSupportListeners } from "./lib/supportLog";
import "./styles.css";

const removeListeners = installSupportListeners(window);
if (import.meta.hot) import.meta.hot.dispose(removeListeners);

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

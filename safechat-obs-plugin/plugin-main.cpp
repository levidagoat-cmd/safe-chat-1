#include <ws2tcpip.h>

#include <obs-module.h>
#include <obs-frontend-api.h>
#include <obs.h>
#include <util/bmem.h>

#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <thread>
#include <vector>

#include "httplib.h"

#ifdef SAFECHAT_QT
#include <QMetaObject>
#include <QObject>
#include <QPushButton>
#include <QString>
#include <QWidget>
#endif

OBS_DECLARE_MODULE()

namespace {

constexpr const char *kSceneCollection = "SafeChat";
constexpr const char *kSceneName = "SafeChat";
constexpr const char *kSourceName = "SafeChat";
constexpr const char *kChatUrl = "http://localhost:3000/";
constexpr const char *kPluginVersion = "1.0.0";
constexpr int kVerifyPort = 4455;

std::atomic<bool> g_running{false};
httplib::Server g_verify_server;
std::thread g_verify_thread;
std::thread g_watchdog_thread;

#ifdef SAFECHAT_QT
// Anchor object living on the OBS UI thread; used to marshal work onto it.
QObject g_ui_anchor;
#endif

bool any_output_active() {
	return obs_frontend_streaming_active() || obs_frontend_recording_active() ||
	       obs_frontend_replay_buffer_active();
}

void stop_all_outputs() {
	if (obs_frontend_streaming_active())
		obs_frontend_streaming_stop();
	if (obs_frontend_recording_active())
		obs_frontend_recording_stop();
	if (obs_frontend_replay_buffer_active())
		obs_frontend_replay_buffer_stop();
}

// Returns true if the scene already contains an item backed by `source`.
bool scene_has_source(obs_scene_t *scene, const obs_source_t *source) {
	struct ctx {
		const obs_source_t *source;
		bool found = false;
	} c{source};

	obs_scene_enum_items(
	    scene,
	    [](obs_scene_t *, obs_sceneitem_t *item, void *param) -> bool {
		    auto *c = static_cast<ctx *>(param);
		    if (obs_sceneitem_get_source(item) == c->source) {
			    c->found = true;
			    return false;
		    }
		    return true;
		    },
	    &c);
	return c.found;
}

// Make sure the "SafeChat" scene collection exists, is active, and contains
// a single scene with a browser source pointed at the SafeChat web app.
void ensure_safechat_scene() {
	char **collections = obs_frontend_get_scene_collections();
	bool have_collection = false;
	if (collections) {
		for (char **cur = collections; *cur; cur++) {
			if (strcmp(*cur, kSceneCollection) == 0) {
				have_collection = true;
				break;
			}
		}
		bfree(collections);
	}
	if (!have_collection) {
		blog(LOG_INFO, "[SafeChat] Creating scene collection '%s'", kSceneCollection);
		obs_frontend_add_scene_collection(kSceneCollection);
		return; // collection switch is async; populate on next tick
	}

	char *current = obs_frontend_get_current_scene_collection();
	if (!current || strcmp(current, kSceneCollection) != 0) {
		bfree(current);
		obs_frontend_set_current_scene_collection(kSceneCollection);
		return; // wait until the switch completes
	}
	bfree(current);

	obs_scene_t *scene = obs_get_scene_by_name(kSceneName);
	bool created_scene = false;
	if (!scene) {
		scene = obs_scene_create(kSceneName);
		created_scene = true;
		blog(LOG_INFO, "[SafeChat] Created scene '%s'", kSceneName);
	}
	if (!scene)
		return;

	obs_source_t *chat_source = obs_get_source_by_name(kSourceName);
	if (!chat_source) {
		obs_data_t *settings = obs_data_create();
		obs_data_set_string(settings, "url", kChatUrl);

		struct obs_video_info ovi;
		if (obs_get_video_info(&ovi)) {
			obs_data_set_int(settings, "width", (int)ovi.base_width);
			obs_data_set_int(settings, "height", (int)ovi.base_height);
			obs_data_set_int(settings, "fps",
					 (int)(ovi.fps_num / (ovi.fps_den ? ovi.fps_den : 1)));
		}
		// Keep the page alive at all times so starting virtual cam or
		// switching scenes never reloads SafeChat and drops the socket.
		obs_data_set_bool(settings, "shutdown", false);

		chat_source = obs_source_create("browser_source", kSourceName, settings, nullptr);
		obs_data_release(settings);

		if (!chat_source) {
			blog(LOG_WARNING,
			     "[SafeChat] Failed to create browser source (is obs-browser loaded?)");
			return;
		}
		blog(LOG_INFO, "[SafeChat] Created browser source '%s' -> %s", kSourceName, kChatUrl);
	}

	// One-time fix: sources created before the shutdown fix still have
	// "shutdown" enabled, which reloads the page (and drops chat) whenever
	// the source becomes temporarily invisible, e.g. when virtual cam starts.
	static bool shutdown_fixed = false;
	if (!shutdown_fixed && chat_source) {
		obs_data_t *fix = obs_source_get_settings(chat_source);
		obs_data_set_bool(fix, "shutdown", false);
		obs_source_update(chat_source, fix);
		obs_data_release(fix);
		shutdown_fixed = true;
	}

	if (!scene_has_source(scene, chat_source)) {
		obs_scene_add(scene, chat_source);
		blog(LOG_INFO, "[SafeChat] Added '%s' to scene", kSourceName);
	}

	if (created_scene)
		obs_frontend_set_current_scene(obs_scene_get_source(scene));
}

// Source types that would let someone capture their screen/game into OBS.
// These are removed as soon as they appear in the scene collection.
bool is_blocked_capture_source(const char *id) {
	return id && (!strcmp(id, "game-capture") || !strcmp(id, "monitor_capture") ||
		      !strcmp(id, "window_capture"));
}

void remove_capture_sources() {
	std::vector<obs_source_t *> blocked;

	obs_enum_sources(
	    [](void *param, obs_source_t *source) -> bool {
		    auto *list = static_cast<std::vector<obs_source_t *> *>(param);
		    const char *id = obs_source_get_id(source);
		    if (is_blocked_capture_source(id))
			    list->push_back(source);
		    return true;
	    },
	    &blocked);

	for (obs_source_t *source : blocked) {
		blog(LOG_WARNING, "[SafeChat] Removing blocked capture source '%s'",
		     obs_source_get_name(source));
		obs_source_remove(source);
	}
}

void enforce_lockdown() {
	stop_all_outputs();
	ensure_safechat_scene();
	remove_capture_sources();
}

// Hide OBS output controls (stream / record / replay) while keeping editing
// features (scenes, sources, filters, transitions, virtual cam) usable.
void apply_ui_lockdown() {
#ifdef SAFECHAT_QT
	QWidget *main = static_cast<QWidget *>(obs_frontend_get_main_window());
	if (!main)
		return;

	static const char *const kOutputButtons[] = {
	    "streamButton",      "broadcastButton", "recordButton",
	    "pauseRecordButton", "replayBufferButton", "saveReplayButton",
	};
	for (const char *name : kOutputButtons) {
		QPushButton *btn = main->findChild<QPushButton *>(QString::fromLatin1(name));
		if (btn) {
			btn->setVisible(false);
			btn->setEnabled(false);
		}
	}
#endif
}

// Runs on the OBS UI thread.
void ui_tick() {
	if (!g_running)
		return;
	enforce_lockdown();
	apply_ui_lockdown();
}

void queue_ui_tick() {
#ifdef SAFECHAT_QT
	QMetaObject::invokeMethod(&g_ui_anchor, [] { ui_tick(); }, Qt::QueuedConnection);
#else
	ui_tick();
#endif
}

void on_obs_event(enum obs_frontend_event event, void *private_data) {
	UNUSED_PARAMETER(private_data);

	switch (event) {
	case OBS_FRONTEND_EVENT_STREAMING_STARTING:
	case OBS_FRONTEND_EVENT_STREAMING_STARTED:
	case OBS_FRONTEND_EVENT_RECORDING_STARTING:
	case OBS_FRONTEND_EVENT_RECORDING_STARTED:
	case OBS_FRONTEND_EVENT_REPLAY_BUFFER_STARTING:
	case OBS_FRONTEND_EVENT_REPLAY_BUFFER_STARTED:
		blog(LOG_WARNING, "[SafeChat] Blocked: output attempted while SafeChat Gate is active.");
		stop_all_outputs();
		break;

	case OBS_FRONTEND_EVENT_FINISHED_LOADING:
	case OBS_FRONTEND_EVENT_SCENE_COLLECTION_CHANGED:
	case OBS_FRONTEND_EVENT_SCENE_COLLECTION_LIST_CHANGED:
	case OBS_FRONTEND_EVENT_PROFILE_CHANGED:
		ui_tick();
		break;

	default:
		break;
	}
}

void watchdog_loop() {
	while (g_running) {
		std::this_thread::sleep_for(std::chrono::milliseconds(250));
		queue_ui_tick();
	}
}

void verify_loop() {
	g_verify_server.Get("/verify", [](const httplib::Request &, httplib::Response &res) {
		res.set_header("Access-Control-Allow-Origin", "*");
		bool safe = !any_output_active();
		char body[256];
		snprintf(body, sizeof(body),
			 "{\"safe\":%s,\"locked\":true,\"collection\":\"%s\","
			 "\"pluginVersion\":\"%s\"}",
			 safe ? "true" : "false", kSceneCollection, kPluginVersion);
		res.set_content(body, "application/json");
	});

	g_verify_server.Options("/verify", [](const httplib::Request &, httplib::Response &res) {
		res.set_header("Access-Control-Allow-Origin", "*");
		res.set_header("Access-Control-Allow-Methods", "GET, OPTIONS");
		res.set_header("Access-Control-Allow-Headers", "Content-Type");
		res.status = 204;
	});

	g_verify_server.listen("127.0.0.1", kVerifyPort);
}

} // namespace

extern "C" bool obs_module_load(void) {
	g_running = true;

	obs_frontend_add_event_callback(on_obs_event, nullptr);

	g_verify_thread = std::thread(verify_loop);
	g_watchdog_thread = std::thread(watchdog_loop);

	blog(LOG_INFO, "[SafeChat] SafeChat Gate loaded (v%s).", kPluginVersion);
	return true;
}

extern "C" void obs_module_unload(void) {
	g_running = false;
	obs_frontend_remove_event_callback(on_obs_event, nullptr);

	g_verify_server.stop();
	if (g_verify_thread.joinable())
		g_verify_thread.join();
	if (g_watchdog_thread.joinable())
		g_watchdog_thread.join();

	blog(LOG_INFO, "[SafeChat] SafeChat Gate unloaded.");
}

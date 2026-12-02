# SPDX-License-Identifier: GPL-3.0-or-later

UUID := $(shell sed -n 's/.*"uuid": *"\([^"]*\)".*/\1/p' metadata.json)
VERSION := $(shell sed -n 's/.*"version-name": *"\([^"]*\)".*/\1/p' metadata.json)

# Everything below builds paths from the UUID, including directories that
# get replaced. Refuse to continue without one.
ifeq ($(strip $(UUID)),)
$(error Could not read the extension UUID from metadata.json)
endif

DOMAIN := $(UUID)
BUILD := build
STAGE := $(BUILD)/$(UUID)
ZIP := $(BUILD)/$(UUID).shell-extension.zip
EXTENSIONS_DIR := $(HOME)/.local/share/gnome-shell/extensions
INSTALL_DIR := $(EXTENSIONS_DIR)/$(UUID)

SOURCES := extension.js prefs.js $(wildcard lib/*.js)
ASSETS := metadata.json stylesheet.css LICENSE
ICONS := $(shell find icons -name '*.svg')
SCHEMA := schemas/org.gnome.shell.extensions.llama-swap-menu.gschema.xml
PO := $(wildcard po/*.po)

.PHONY: all pack install uninstall lint test test-integration check pot clean nested

all: pack

# The zip holds sources only: GNOME Shell compiles the schema on install,
# and extensions.gnome.org rejects uploads with compiled schemas.
pack: $(ZIP)

$(ZIP): $(SOURCES) $(ASSETS) $(ICONS) $(SCHEMA) $(PO)
	rm -rf "$(STAGE)" "$(ZIP)"
	mkdir -p "$(STAGE)/lib" "$(STAGE)/schemas"
	cp $(ASSETS) extension.js prefs.js "$(STAGE)/"
	cp lib/*.js "$(STAGE)/lib/"
	cp $(SCHEMA) "$(STAGE)/schemas/"
	cp -r icons "$(STAGE)/"
	for po in $(PO); do \
		lang=$$(basename $$po .po); \
		mkdir -p "$(STAGE)/locale/$$lang/LC_MESSAGES"; \
		msgfmt --check -o "$(STAGE)/locale/$$lang/LC_MESSAGES/$(DOMAIN).mo" $$po || exit 1; \
	done
	cd "$(STAGE)" && zip -qr "../$(notdir $(ZIP))" .
	@echo "Packed $(ZIP)"

# Unpack into the per-user extension directory. Log out and back in (on
# Wayland) for GNOME Shell to pick up a first install or a code change.
install: pack
	rm -rf "$(INSTALL_DIR)"
	mkdir -p "$(INSTALL_DIR)"
	unzip -q "$(ZIP)" -d "$(INSTALL_DIR)"
	glib-compile-schemas --strict "$(INSTALL_DIR)/schemas"
	@echo "Installed to $(INSTALL_DIR)"

uninstall:
	rm -rf "$(INSTALL_DIR)"

lint:
	npx eslint .

test:
	gjs -m tests/unit.js

# Starts a private llama-swap on a spare port; needs llama-swap and python3.
test-integration:
	gjs -m tests/integration.js

check: lint test
	glib-compile-schemas --strict --dry-run schemas

pot:
	xgettext --from-code=UTF-8 --language=JavaScript \
		--package-name="$(UUID)" --package-version="$(VERSION)" \
		--add-comments=Translators --keyword=_ --keyword=ngettext:1,2 \
		--output=po/$(DOMAIN).pot $(SOURCES)

# GNOME Shell in a window with its own profile, for trying changes without
# logging out. Pass options with ARGS, e.g. make nested ARGS="--server URL".
nested: pack
	tools/nested.sh $(ARGS)

clean:
	rm -rf "$(BUILD)"

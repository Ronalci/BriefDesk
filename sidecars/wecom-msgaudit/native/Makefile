CC ?= gcc
CFLAGS ?= -O2 -Wall -Wextra -std=c11
SDK_DIR ?= ./sdk
TARGET := wecom_bridge

.PHONY: all check-sdk clean

all: check-sdk $(TARGET)

check-sdk:
	@if [ ! -f "$(SDK_DIR)/WeWorkFinanceSdk_C.h" ] || [ ! -f "$(SDK_DIR)/libWeWorkFinanceSdk_C.so" ]; then \
		echo "ERROR: Tencent WeCom Finance C SDK files are missing in $(SDK_DIR)/"; \
		echo "Place official Linux x86-64 files from WeCom Admin Console:"; \
		echo "  - $(SDK_DIR)/WeWorkFinanceSdk_C.h"; \
		echo "  - $(SDK_DIR)/libWeWorkFinanceSdk_C.so"; \
		exit 1; \
	fi

$(TARGET): wecom_bridge.c
	$(CC) $(CFLAGS) -I"$(SDK_DIR)" wecom_bridge.c -o $(TARGET) \
		-L"$(SDK_DIR)" -lWeWorkFinanceSdk_C -Wl,-rpath,'$$ORIGIN/sdk'

clean:
	rm -f $(TARGET)

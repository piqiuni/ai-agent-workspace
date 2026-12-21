#ifndef SOVREL_MOBILE_SECURITY_CORE_H
#define SOVREL_MOBILE_SECURITY_CORE_H

#include <stddef.h>
#include <stdint.h>

int32_t sovrel_core_call(
    const uint8_t *input_ptr,
    size_t input_len,
    uint8_t **output_ptr,
    size_t *output_len);

void sovrel_core_free(uint8_t *pointer, size_t length);

#endif
